//! Provider-independent usage accounting.
//!
//! Every provider reports token usage differently (or not at all). This module
//! normalizes whatever a provider gives us into ONE shape, prices it with a
//! versioned per-model rate card, and writes a durable per-inference record.
//!
//! ## Normalization contract
//!
//! [`TokenUsage`] holds four counters. Two of them are **subsets**, not
//! additional buckets — this is the single most important rule here:
//!
//! * `cached_input_tokens` ⊆ `input_tokens` (a cache *hit* is still prompt
//!   tokens; providers report it inside `prompt_tokens`).
//! * `reasoning_tokens` ⊆ `output_tokens` (thinking tokens are billed as
//!   completion tokens; providers report them inside `completion_tokens`).
//!
//! So a pass is never charged `input + cached` or `output + reasoning`. The
//! weighted calculation splits `input_tokens` into its cached and uncached
//! portions (each at its own rate) and charges `output_tokens` once.
//!
//! ## Immutability of historical charges
//!
//! A rate change inserts a NEW `model_rates` row with a higher `rate_version`.
//! Existing rows are never updated, and every `inference_usage_records` row
//! stores the exact rate snapshot it was priced with, so a later rate change
//! cannot retroactively alter a historical charge.
//!
//! ## No conversation content
//!
//! Records contain token counts, model identity, pass metadata, and the rate
//! snapshot. They never contain prompts, responses, tool output, or attachment
//! bytes.

use sqlx::SqlitePool;

use crate::auth::now_unix;

/// Micro-credits per credit. Weighted charges are stored as integers in
/// micro-credits so the arithmetic stays exact (no float drift).
pub const MICRO_CREDITS_PER_CREDIT: i64 = 1_000_000;

/// Rates are quoted per this many tokens.
pub const RATE_UNIT_TOKENS: i64 = 1_000;

/// The fallback rate key applied to any model without an explicit rate row.
pub const FALLBACK_RATE_KEY: &str = "*";

/// Approximate characters per token used by the estimator. Deliberately a
/// simple, documented heuristic: it is only ever used when a provider reports
/// no usage, and every such record is labeled `estimated`.
pub const CHARS_PER_TOKEN: u64 = 4;

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

/// Whether a record's token counts came from the provider or from our estimate.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum UsageSource {
    /// The provider reported usage for this pass.
    Provider,
    /// The provider reported nothing usable; counts are a labeled estimate.
    #[default]
    Estimated,
}

impl UsageSource {
    pub fn as_str(self) -> &'static str {
        match self {
            UsageSource::Provider => "provider",
            UsageSource::Estimated => "estimated",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "provider" => Some(UsageSource::Provider),
            "estimated" => Some(UsageSource::Estimated),
            _ => None,
        }
    }
}

/// Which inference pass a record describes. A single user turn can produce many
/// passes (tool follow-ups, retries, ULTRA stages, subagents), and each one is
/// billed separately.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PassKind {
    /// The first provider call of the turn.
    Primary,
    /// A follow-up pass after tool results were fed back.
    ToolFollowUp,
    /// A tool-free handoff that reduces a growing turn's context.
    Compaction,
    /// A provider-level retry of a failed attempt.
    Retry,
    /// ULTRA verification stage.
    UltraVerify,
    /// ULTRA self-review/refine stage.
    UltraReview,
    /// The graceful concluding pass after the tool budget ran out.
    Concluding,
    /// A nested subagent inference.
    Subagent,
}

impl PassKind {
    pub fn as_str(self) -> &'static str {
        match self {
            PassKind::Primary => "primary",
            PassKind::ToolFollowUp => "tool_follow_up",
            PassKind::Compaction => "compaction",
            PassKind::Retry => "retry",
            PassKind::UltraVerify => "ultra_verify",
            PassKind::UltraReview => "ultra_review",
            PassKind::Concluding => "concluding",
            PassKind::Subagent => "subagent",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "primary" => Some(PassKind::Primary),
            "tool_follow_up" => Some(PassKind::ToolFollowUp),
            "compaction" => Some(PassKind::Compaction),
            "retry" => Some(PassKind::Retry),
            "ultra_verify" => Some(PassKind::UltraVerify),
            "ultra_review" => Some(PassKind::UltraReview),
            "concluding" => Some(PassKind::Concluding),
            "subagent" => Some(PassKind::Subagent),
            _ => None,
        }
    }
}

// ---------------------------------------------------------------------------
// Normalized usage
// ---------------------------------------------------------------------------

/// Normalized token usage for one inference pass.
///
/// `cached_input_tokens` is a SUBSET of `input_tokens` and `reasoning_tokens` is
/// a SUBSET of `output_tokens`; see the module docs.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct TokenUsage {
    pub input_tokens: u64,
    pub cached_input_tokens: u64,
    pub output_tokens: u64,
    pub reasoning_tokens: u64,
    pub source: UsageSource,
}

impl TokenUsage {
    /// Prompt tokens billed at the full (uncached) input rate.
    pub fn uncached_input_tokens(&self) -> u64 {
        self.input_tokens.saturating_sub(self.cached_input_tokens)
    }

    /// Whether this pass carries any billable tokens at all.
    pub fn is_empty(&self) -> bool {
        self.input_tokens == 0 && self.output_tokens == 0
    }
}

/// Normalize provider-reported counters into [`TokenUsage`].
///
/// `cached` and `reasoning` are clamped to their parent bucket so a provider
/// that reports a subset larger than the total (or reports only the subset)
/// can never inflate a charge. Returns `None` when the provider reported
/// neither an input nor an output count — the caller must then estimate.
pub fn normalize_provider_usage(
    input: Option<u64>,
    output: Option<u64>,
    cached: Option<u64>,
    reasoning: Option<u64>,
) -> Option<TokenUsage> {
    if input.is_none() && output.is_none() {
        return None;
    }
    let input_tokens = input.unwrap_or(0);
    let output_tokens = output.unwrap_or(0);
    Some(TokenUsage {
        input_tokens,
        // A cache hit is part of the prompt, never an extra bucket.
        cached_input_tokens: cached.unwrap_or(0).min(input_tokens),
        output_tokens,
        // Thinking tokens are part of the completion, never an extra bucket.
        reasoning_tokens: reasoning.unwrap_or(0).min(output_tokens),
        source: UsageSource::Provider,
    })
}

/// Estimate tokens from a character count (documented heuristic).
pub fn estimate_tokens_from_chars(chars: u64) -> u64 {
    chars.div_ceil(CHARS_PER_TOKEN)
}

/// Build a labeled estimate when the provider reported nothing usable.
///
/// `prompt_chars` is the serialized size of everything sent to the model and
/// `output_chars` the size of what came back. The result is always
/// `UsageSource::Estimated` so it is identifiable after the fact.
pub fn estimate_usage(prompt_chars: u64, output_chars: u64) -> TokenUsage {
    TokenUsage {
        input_tokens: estimate_tokens_from_chars(prompt_chars),
        cached_input_tokens: 0,
        output_tokens: estimate_tokens_from_chars(output_chars),
        reasoning_tokens: 0,
        source: UsageSource::Estimated,
    }
}

/// Whether a failed provider attempt may have consumed upstream tokens.
///
/// This is the Phase 2 refinement of Phase 1's retry accounting: a request the
/// provider **rejected before processing** (a confirmed 429/503 with no body
/// streamed, or a connection that never opened) must not be charged, while an
/// **ambiguous** failure (the stream started, then broke) may have consumed
/// tokens and must not be silently assumed free either.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AttemptOutcome {
    /// The provider confirmed it did not process the request (e.g. 429/503
    /// rejection, connection refused). Never charged.
    Rejected,
    /// Processing may have occurred (stream started then failed, timeout after
    /// send). Charged as a labeled estimate, never assumed free.
    Ambiguous,
}

impl AttemptOutcome {
    /// Whether this attempt should produce a billable usage record.
    pub fn is_billable(self) -> bool {
        matches!(self, AttemptOutcome::Ambiguous)
    }
}

/// Resolve the usage for a pass: provider-reported when available, otherwise a
/// labeled estimate.
///
/// The distinction that matters: `None` means the provider gave us **no usage
/// metadata at all** (estimate it), while `Some(zeros)` means the provider
/// **explicitly reported zero** tokens (a genuine, billable-zero report that must
/// be preserved, never replaced by an estimate).
pub fn resolve_usage(
    reported: Option<TokenUsage>,
    prompt_chars: u64,
    output_chars: u64,
) -> TokenUsage {
    match reported {
        Some(u) => u,
        None => estimate_usage(prompt_chars, output_chars),
    }
}

// ---------------------------------------------------------------------------
// Rate cards
// ---------------------------------------------------------------------------

/// A versioned per-model rate card. Rates are credits per 1,000 tokens.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RateCard {
    pub model_key: String,
    pub rate_version: i64,
    pub input_per_1k: i64,
    pub output_per_1k: i64,
    pub cached_input_per_1k: i64,
}

impl RateCard {
    /// The built-in fallback used when the database has no rate rows at all.
    pub fn fallback() -> Self {
        RateCard {
            model_key: FALLBACK_RATE_KEY.to_string(),
            rate_version: 1,
            input_per_1k: 1_000_000,
            output_per_1k: 3_000_000,
            cached_input_per_1k: 250_000,
        }
    }
}

/// Price a pass in micro-credits using exact integer arithmetic.
///
/// `uncached_input * input_rate + cached_input * cached_rate + output * output_rate`,
/// all divided by [`RATE_UNIT_TOKENS`] with half-up rounding. Reasoning tokens
/// are NOT added: they are already inside `output_tokens`.
pub fn weighted_micro_credits(usage: &TokenUsage, rate: &RateCard) -> i64 {
    let uncached = usage.uncached_input_tokens() as i128;
    let cached = usage.cached_input_tokens as i128;
    let output = usage.output_tokens as i128;

    let numerator = uncached * rate.input_per_1k as i128
        + cached * rate.cached_input_per_1k as i128
        + output * rate.output_per_1k as i128;

    let unit = RATE_UNIT_TOKENS as i128;
    // Half-up rounding on a non-negative numerator.
    let rounded = (numerator + unit / 2) / unit;
    i64::try_from(rounded).unwrap_or(i64::MAX)
}

/// Convenience: weighted credits as a decimal credit value (for display only —
/// never use the float for storage or comparison).
pub fn micro_credits_to_credits(micro: i64) -> f64 {
    micro as f64 / MICRO_CREDITS_PER_CREDIT as f64
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

/// Load the newest rate card for `model_key`, falling back to the `*` row and
/// then to the built-in default. Never fails: accounting must not break a turn.
pub async fn load_rate_card(db: &SqlitePool, model_key: &str) -> RateCard {
    for key in [model_key, FALLBACK_RATE_KEY] {
        let row: Option<(i64, i64, i64, i64)> = sqlx::query_as(
            "SELECT rate_version, input_credits_per_1k, output_credits_per_1k,
                    cached_input_credits_per_1k
             FROM model_rates WHERE model_key = ?
             ORDER BY rate_version DESC LIMIT 1",
        )
        .bind(key)
        .fetch_optional(db)
        .await
        .ok()
        .flatten();
        if let Some((version, input, output, cached)) = row {
            return RateCard {
                model_key: key.to_string(),
                rate_version: version,
                input_per_1k: input,
                output_per_1k: output,
                cached_input_per_1k: cached,
            };
        }
    }
    RateCard::fallback()
}

/// Publish a NEW rate version for `model_key` and return it.
///
/// Existing versions are never mutated, so historical charges stay intact.
pub async fn publish_rate(
    db: &SqlitePool,
    model_key: &str,
    input_per_1k: i64,
    output_per_1k: i64,
    cached_input_per_1k: i64,
) -> Result<RateCard, sqlx::Error> {
    let next: i64 = sqlx::query_scalar(
        "SELECT COALESCE(MAX(rate_version), 0) + 1 FROM model_rates WHERE model_key = ?",
    )
    .bind(model_key)
    .fetch_one(db)
    .await?;

    sqlx::query(
        "INSERT INTO model_rates
            (model_key, rate_version, input_credits_per_1k, output_credits_per_1k,
             cached_input_credits_per_1k, effective_from, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(model_key)
    .bind(next)
    .bind(input_per_1k)
    .bind(output_per_1k)
    .bind(cached_input_per_1k)
    .bind(now_unix())
    .bind(now_unix())
    .execute(db)
    .await?;

    Ok(RateCard {
        model_key: model_key.to_string(),
        rate_version: next,
        input_per_1k,
        output_per_1k,
        cached_input_per_1k,
    })
}

/// One durable per-inference usage record (content-free).
#[derive(Debug, Clone, serde::Serialize)]
pub struct UsageRecord {
    pub id: i64,
    pub request_id: String,
    pub user_id: i64,
    pub model_id: Option<i64>,
    pub provider: String,
    pub model_identifier: String,
    pub requested_model: String,
    pub auto_routed: bool,
    pub pass_index: i64,
    pub pass_kind: String,
    pub input_tokens: i64,
    pub cached_input_tokens: i64,
    pub output_tokens: i64,
    pub reasoning_tokens: i64,
    pub usage_source: String,
    pub rate_version: i64,
    pub input_rate: i64,
    pub output_rate: i64,
    pub cached_input_rate: i64,
    pub weighted_credits: i64,
    pub created_at: i64,
}

impl UsageRecord {
    /// Convert a database row into a record.
    pub fn from_row(r: UsageRecordRow) -> Self {
        UsageRecord {
            id: r.id,
            request_id: r.request_id,
            user_id: r.user_id,
            model_id: r.model_id,
            provider: r.provider,
            model_identifier: r.model_identifier,
            requested_model: r.requested_model,
            auto_routed: r.auto_routed != 0,
            pass_index: r.pass_index,
            pass_kind: r.pass_kind,
            input_tokens: r.input_tokens,
            cached_input_tokens: r.cached_input_tokens,
            output_tokens: r.output_tokens,
            reasoning_tokens: r.reasoning_tokens,
            usage_source: r.usage_source,
            rate_version: r.rate_version,
            input_rate: r.input_rate,
            output_rate: r.output_rate,
            cached_input_rate: r.cached_input_rate,
            weighted_credits: r.weighted_credits,
            created_at: r.created_at,
        }
    }
}

/// Accumulates and persists one record per inference pass for a single turn.
///
/// The recorder owns the turn's identity (request id, user, resolved model,
/// requested model, Auto flag) and the rate card snapshot, so every pass is
/// priced consistently and attributed to the model that actually served it.
#[derive(Debug, Clone)]
pub struct UsageRecorder {
    db: SqlitePool,
    user_id: i64,
    request_id: String,
    model_id: Option<i64>,
    provider: String,
    model_identifier: String,
    requested_model: String,
    auto_routed: bool,
    rate: RateCard,
    pass_index: i64,
}

impl UsageRecorder {
    /// Build a recorder for one turn, loading the model's current rate card.
    #[allow(clippy::too_many_arguments)]
    pub async fn new(
        db: SqlitePool,
        user_id: i64,
        request_id: impl Into<String>,
        model_id: Option<i64>,
        provider: impl Into<String>,
        model_identifier: impl Into<String>,
        requested_model: impl Into<String>,
        auto_routed: bool,
    ) -> Self {
        let provider = provider.into();
        let model_identifier = model_identifier.into();
        let model_key = format!("{provider}/{model_identifier}");
        let rate = load_rate_card(&db, &model_key).await;
        UsageRecorder {
            db,
            user_id,
            request_id: request_id.into(),
            model_id,
            provider,
            model_identifier,
            requested_model: requested_model.into(),
            auto_routed,
            rate,
            pass_index: 0,
        }
    }

    /// The rate card this recorder prices with.
    pub fn rate(&self) -> &RateCard {
        &self.rate
    }

    /// How many passes have been recorded so far.
    pub fn passes_recorded(&self) -> i64 {
        self.pass_index
    }

    /// Record one inference pass. Returns the weighted micro-credits charged.
    ///
    /// Never fails the turn: a persistence error is logged and the computed
    /// charge is still returned so callers can keep accounting in memory.
    pub async fn record(&mut self, kind: PassKind, usage: TokenUsage) -> i64 {
        self.pass_index += 1;
        let credits = weighted_micro_credits(&usage, &self.rate);

        let result = sqlx::query(
            "INSERT INTO inference_usage_records
                (request_id, user_id, model_id, provider, model_identifier, requested_model,
                 auto_routed, pass_index, pass_kind, input_tokens, cached_input_tokens,
                 output_tokens, reasoning_tokens, usage_source, rate_version, input_rate,
                 output_rate, cached_input_rate, weighted_credits, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&self.request_id)
        .bind(self.user_id)
        .bind(self.model_id)
        .bind(&self.provider)
        .bind(&self.model_identifier)
        .bind(&self.requested_model)
        .bind(self.auto_routed as i64)
        .bind(self.pass_index)
        .bind(kind.as_str())
        .bind(usage.input_tokens as i64)
        .bind(usage.cached_input_tokens as i64)
        .bind(usage.output_tokens as i64)
        .bind(usage.reasoning_tokens as i64)
        .bind(usage.source.as_str())
        .bind(self.rate.rate_version)
        .bind(self.rate.input_per_1k)
        .bind(self.rate.output_per_1k)
        .bind(self.rate.cached_input_per_1k)
        .bind(credits)
        .bind(now_unix())
        .execute(&self.db)
        .await;

        if let Err(e) = result {
            tracing::warn!(
                error = %e,
                request_id = %self.request_id,
                pass = self.pass_index,
                "failed to persist inference usage record"
            );
        }
        credits
    }
}

/// Row shape for [`records_for_request`] (a struct because a tuple `FromRow`
/// caps at 16 fields and a usage record has more).
#[derive(Debug, sqlx::FromRow)]
pub struct UsageRecordRow {
    id: i64,
    request_id: String,
    user_id: i64,
    model_id: Option<i64>,
    provider: String,
    model_identifier: String,
    requested_model: String,
    auto_routed: i64,
    pass_index: i64,
    pass_kind: String,
    input_tokens: i64,
    cached_input_tokens: i64,
    output_tokens: i64,
    reasoning_tokens: i64,
    usage_source: String,
    rate_version: i64,
    input_rate: i64,
    output_rate: i64,
    cached_input_rate: i64,
    weighted_credits: i64,
    created_at: i64,
}

/// All usage records for one turn, ordered by pass.
pub async fn records_for_request(
    db: &SqlitePool,
    request_id: &str,
) -> Result<Vec<UsageRecord>, sqlx::Error> {
    let rows: Vec<UsageRecordRow> = sqlx::query_as(
        "SELECT id, request_id, user_id, model_id, provider, model_identifier,
                requested_model, auto_routed, pass_index, pass_kind, input_tokens,
                cached_input_tokens, output_tokens, reasoning_tokens, usage_source,
                rate_version, input_rate, output_rate, cached_input_rate,
                weighted_credits, created_at
         FROM inference_usage_records WHERE request_id = ? ORDER BY pass_index",
    )
    .bind(request_id)
    .fetch_all(db)
    .await?;

    Ok(rows
        .into_iter()
        .map(|r| UsageRecord {
            id: r.id,
            request_id: r.request_id,
            user_id: r.user_id,
            model_id: r.model_id,
            provider: r.provider,
            model_identifier: r.model_identifier,
            requested_model: r.requested_model,
            auto_routed: r.auto_routed != 0,
            pass_index: r.pass_index,
            pass_kind: r.pass_kind,
            input_tokens: r.input_tokens,
            cached_input_tokens: r.cached_input_tokens,
            output_tokens: r.output_tokens,
            reasoning_tokens: r.reasoning_tokens,
            usage_source: r.usage_source,
            rate_version: r.rate_version,
            input_rate: r.input_rate,
            output_rate: r.output_rate,
            cached_input_rate: r.cached_input_rate,
            weighted_credits: r.weighted_credits,
            created_at: r.created_at,
        })
        .collect())
}

/// Total weighted micro-credits charged for one turn.
pub async fn total_credits_for_request(
    db: &SqlitePool,
    request_id: &str,
) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT COALESCE(SUM(weighted_credits), 0) FROM inference_usage_records
         WHERE request_id = ?",
    )
    .bind(request_id)
    .fetch_one(db)
    .await
}

/// Total weighted micro-credits charged to a user.
pub async fn total_credits_for_user(db: &SqlitePool, user_id: i64) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT COALESCE(SUM(weighted_credits), 0) FROM inference_usage_records
         WHERE user_id = ?",
    )
    .bind(user_id)
    .fetch_one(db)
    .await
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn rate(input: i64, output: i64, cached: i64) -> RateCard {
        RateCard {
            model_key: "test/model".into(),
            rate_version: 1,
            input_per_1k: input,
            output_per_1k: output,
            cached_input_per_1k: cached,
        }
    }

    #[test]
    fn provider_usage_normalizes_into_one_shape() {
        let u = normalize_provider_usage(Some(120), Some(45), None, None).unwrap();
        assert_eq!(u.input_tokens, 120);
        assert_eq!(u.output_tokens, 45);
        assert_eq!(u.cached_input_tokens, 0);
        assert_eq!(u.reasoning_tokens, 0);
        assert_eq!(u.source, UsageSource::Provider);
    }

    #[test]
    fn missing_usage_is_not_normalizable() {
        assert!(normalize_provider_usage(None, None, Some(10), Some(5)).is_none());
    }

    #[test]
    fn cached_tokens_are_a_subset_of_input_not_additive() {
        let u = normalize_provider_usage(Some(1000), Some(200), Some(400), None).unwrap();
        assert_eq!(u.input_tokens, 1000);
        assert_eq!(u.cached_input_tokens, 400);
        // The uncached remainder is what gets the full input rate.
        assert_eq!(u.uncached_input_tokens(), 600);
    }

    #[test]
    fn cached_tokens_cannot_exceed_input() {
        let u = normalize_provider_usage(Some(100), Some(10), Some(999), None).unwrap();
        assert_eq!(u.cached_input_tokens, 100);
        assert_eq!(u.uncached_input_tokens(), 0);
    }

    #[test]
    fn reasoning_tokens_are_a_subset_of_output_not_additive() {
        let u = normalize_provider_usage(Some(50), Some(300), None, Some(220)).unwrap();
        assert_eq!(u.output_tokens, 300);
        assert_eq!(u.reasoning_tokens, 220);
    }

    #[test]
    fn reasoning_tokens_cannot_exceed_output() {
        let u = normalize_provider_usage(Some(1), Some(10), None, Some(500)).unwrap();
        assert_eq!(u.reasoning_tokens, 10);
    }

    #[test]
    fn reasoning_tokens_are_not_double_counted_in_credits() {
        // 1000 output tokens of which 800 are reasoning: charged ONCE at the
        // output rate, never output + reasoning.
        let r = rate(1_000_000, 2_000_000, 0);
        let with_reasoning =
            normalize_provider_usage(Some(0), Some(1000), None, Some(800)).unwrap();
        let without_reasoning = normalize_provider_usage(Some(0), Some(1000), None, None).unwrap();
        assert_eq!(
            weighted_micro_credits(&with_reasoning, &r),
            weighted_micro_credits(&without_reasoning, &r)
        );
        // 1000 tokens * 2 credits/1k = 2 credits = 2_000_000 micro-credits.
        assert_eq!(weighted_micro_credits(&with_reasoning, &r), 2_000_000);
    }

    #[test]
    fn cached_tokens_are_charged_at_the_cached_rate_only() {
        let r = rate(1_000_000, 0, 100_000);
        let u = normalize_provider_usage(Some(1000), Some(0), Some(1000), None).unwrap();
        // All 1000 prompt tokens were cache hits: 1000 * 0.1 credits/1k = 0.1 credit.
        assert_eq!(weighted_micro_credits(&u, &r), 100_000);
    }

    #[test]
    fn mixed_cached_and_uncached_input_is_split_correctly() {
        let r = rate(1_000_000, 0, 100_000);
        let u = normalize_provider_usage(Some(1000), Some(0), Some(400), None).unwrap();
        // 600 uncached * 1.0 + 400 cached * 0.1 = 600 + 40 = 640 micro-credits.
        assert_eq!(weighted_micro_credits(&u, &r), 640_000);
    }

    #[test]
    fn weighted_calculation_is_exact_for_fractional_rates() {
        let r = rate(1_500_000, 4_500_000, 0);
        let u = normalize_provider_usage(Some(1), Some(1), None, None).unwrap();
        // (1*1.5 + 1*4.5) / 1000 credits = 0.006 credits = 6000 micro-credits.
        assert_eq!(weighted_micro_credits(&u, &r), 6_000);
    }

    #[test]
    fn weighted_calculation_rounds_half_up() {
        let r = rate(1, 0, 0);
        // 1 token * 1 micro-credit/1k = 0.001 micro-credits -> rounds to 0.
        let u = normalize_provider_usage(Some(1), Some(0), None, None).unwrap();
        assert_eq!(weighted_micro_credits(&u, &r), 0);
        // 500 tokens * 1/1k = 0.5 -> rounds up to 1.
        let u = normalize_provider_usage(Some(500), Some(0), None, None).unwrap();
        assert_eq!(weighted_micro_credits(&u, &r), 1);
    }

    #[test]
    fn zero_usage_costs_nothing() {
        let r = rate(1_000_000, 3_000_000, 250_000);
        let u = normalize_provider_usage(Some(0), Some(0), None, None).unwrap();
        assert_eq!(weighted_micro_credits(&u, &r), 0);
    }

    #[test]
    fn estimate_is_labeled_and_derived_from_chars() {
        let u = estimate_usage(400, 40);
        assert_eq!(u.source, UsageSource::Estimated);
        assert_eq!(u.input_tokens, 100);
        assert_eq!(u.output_tokens, 10);
        assert_eq!(u.cached_input_tokens, 0);
        assert_eq!(u.reasoning_tokens, 0);
    }

    #[test]
    fn resolve_usage_prefers_provider_and_falls_back_to_estimate() {
        let reported = normalize_provider_usage(Some(10), Some(5), None, None);
        let u = resolve_usage(reported, 4000, 400);
        assert_eq!(u.source, UsageSource::Provider);
        assert_eq!(u.input_tokens, 10);

        // No usage metadata at all -> labeled estimate.
        let u = resolve_usage(None, 4000, 400);
        assert_eq!(u.source, UsageSource::Estimated);
        assert_eq!(u.input_tokens, 1000);
    }

    #[test]
    fn explicit_zero_usage_is_preserved_not_estimated() {
        // A provider that explicitly reports zero tokens is a genuine report and
        // must NOT be replaced by an estimate (Phase 2 edge case).
        let zeros = normalize_provider_usage(Some(0), Some(0), None, None);
        assert!(zeros.is_some(), "explicit zeros are still a report");
        let u = resolve_usage(zeros, 4000, 400);
        assert_eq!(u.source, UsageSource::Provider);
        assert_eq!(u.input_tokens, 0);
        assert_eq!(u.output_tokens, 0);
        assert!(u.is_empty());
    }

    #[test]
    fn rejected_attempts_are_not_billable_but_ambiguous_ones_are() {
        assert!(!AttemptOutcome::Rejected.is_billable());
        assert!(AttemptOutcome::Ambiguous.is_billable());
    }

    #[test]
    fn usage_source_round_trips() {
        for s in [UsageSource::Provider, UsageSource::Estimated] {
            assert_eq!(UsageSource::parse(s.as_str()), Some(s));
        }
        assert_eq!(UsageSource::parse("nonsense"), None);
    }

    #[test]
    fn pass_kind_round_trips() {
        for k in [
            PassKind::Primary,
            PassKind::ToolFollowUp,
            PassKind::Compaction,
            PassKind::Retry,
            PassKind::UltraVerify,
            PassKind::UltraReview,
            PassKind::Concluding,
            PassKind::Subagent,
        ] {
            assert_eq!(PassKind::parse(k.as_str()), Some(k));
        }
        assert_eq!(PassKind::parse("nope"), None);
    }

    #[test]
    fn micro_credits_convert_to_credits_for_display() {
        assert!((micro_credits_to_credits(2_500_000) - 2.5).abs() < f64::EPSILON);
    }
}

#[cfg(test)]
mod ledger_tests {
    use super::*;

    async fn db() -> SqlitePool {
        let db = crate::database::init("sqlite::memory:").await.unwrap();
        crate::database::run_migrations(&db).await.unwrap();
        db
    }

    async fn user(db: &SqlitePool) -> i64 {
        sqlx::query_scalar::<_, i64>(
            "INSERT INTO users (email, password_hash) VALUES ('acct@sing.ai','x') RETURNING id",
        )
        .fetch_one(db)
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn records_one_row_per_pass_with_sequential_indices() {
        let db = db().await;
        let uid = user(&db).await;
        let mut rec = UsageRecorder::new(
            db.clone(),
            uid,
            "req-multi",
            None,
            "logfare",
            "auto",
            "auto",
            true,
        )
        .await;

        rec.record(PassKind::Primary, estimate_usage(400, 40)).await;
        rec.record(PassKind::ToolFollowUp, estimate_usage(800, 80))
            .await;
        rec.record(PassKind::Retry, estimate_usage(400, 0)).await;
        rec.record(PassKind::UltraVerify, estimate_usage(200, 20))
            .await;
        rec.record(PassKind::Subagent, estimate_usage(100, 10))
            .await;

        let rows = records_for_request(&db, "req-multi").await.unwrap();
        assert_eq!(rows.len(), 5, "every inference pass gets its own record");
        assert_eq!(
            rows.iter().map(|r| r.pass_index).collect::<Vec<_>>(),
            vec![1, 2, 3, 4, 5]
        );
        assert_eq!(
            rows.iter()
                .map(|r| r.pass_kind.as_str())
                .collect::<Vec<_>>(),
            vec![
                "primary",
                "tool_follow_up",
                "retry",
                "ultra_verify",
                "subagent"
            ]
        );
        assert_eq!(rec.passes_recorded(), 5);
    }

    #[tokio::test]
    async fn auto_mode_records_the_model_that_actually_served_the_pass() {
        let db = db().await;
        let uid = user(&db).await;
        let mut rec = UsageRecorder::new(
            db.clone(),
            uid,
            "req-auto",
            None,
            "logfare",
            "kimi-k3.1-pro",
            "auto",
            true,
        )
        .await;
        rec.record(PassKind::Primary, estimate_usage(400, 40)).await;

        let rows = records_for_request(&db, "req-auto").await.unwrap();
        assert_eq!(rows[0].requested_model, "auto");
        assert!(rows[0].auto_routed);
        assert_eq!(rows[0].provider, "logfare");
        assert_eq!(rows[0].model_identifier, "kimi-k3.1-pro");
    }

    #[tokio::test]
    async fn a_new_rate_version_does_not_change_historical_charges() {
        let db = db().await;
        let uid = user(&db).await;
        // Publish version 1 for this model, then price a pass with it.
        publish_rate(&db, "logfare/auto", 1_000_000, 2_000_000, 0)
            .await
            .unwrap();
        let mut rec = UsageRecorder::new(
            db.clone(),
            uid,
            "req-rate",
            None,
            "logfare",
            "auto",
            "auto",
            false,
        )
        .await;
        let usage = normalize_provider_usage(Some(1000), Some(1000), None, None).unwrap();
        let first = rec.record(PassKind::Primary, usage).await;

        // Publish a much higher version 2.
        let v2 = publish_rate(&db, "logfare/auto", 9_000_000, 9_000_000, 0)
            .await
            .unwrap();
        assert_eq!(v2.rate_version, 2);

        let rows = records_for_request(&db, "req-rate").await.unwrap();
        assert_eq!(rows[0].weighted_credits, first);
        assert_eq!(rows[0].rate_version, 1, "historical row keeps its snapshot");

        // A NEW recorder picks up version 2.
        let mut rec2 = UsageRecorder::new(
            db.clone(),
            uid,
            "req-rate-2",
            None,
            "logfare",
            "auto",
            "auto",
            false,
        )
        .await;
        let second = rec2.record(PassKind::Primary, usage).await;
        assert!(second > first, "new charges use the new rate");
        let rows2 = records_for_request(&db, "req-rate-2").await.unwrap();
        assert_eq!(rows2[0].rate_version, 2);
    }

    #[tokio::test]
    async fn records_never_store_conversation_content() {
        let db = db().await;
        let uid = user(&db).await;
        let mut rec = UsageRecorder::new(
            db.clone(),
            uid,
            "req-content",
            None,
            "logfare",
            "auto",
            "auto",
            false,
        )
        .await;
        rec.record(PassKind::Primary, estimate_usage(400, 40)).await;

        let cols: Vec<String> =
            sqlx::query_scalar("SELECT name FROM pragma_table_info('inference_usage_records')")
                .fetch_all(&db)
                .await
                .unwrap();
        for forbidden in ["content", "prompt", "response", "message", "text", "body"] {
            assert!(
                !cols.iter().any(|c| c.contains(forbidden)),
                "ledger must not have a {forbidden} column"
            );
        }
    }

    #[tokio::test]
    async fn totals_sum_every_pass_of_a_turn() {
        let db = db().await;
        let uid = user(&db).await;
        let mut rec = UsageRecorder::new(
            db.clone(),
            uid,
            "req-total",
            None,
            "logfare",
            "auto",
            "auto",
            false,
        )
        .await;
        let a = rec.record(PassKind::Primary, estimate_usage(400, 40)).await;
        let b = rec
            .record(PassKind::ToolFollowUp, estimate_usage(400, 40))
            .await;
        assert_eq!(
            total_credits_for_request(&db, "req-total").await.unwrap(),
            a + b
        );
        assert_eq!(total_credits_for_user(&db, uid).await.unwrap(), a + b);
    }
}
