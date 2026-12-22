//! Deterministic "Auto" model router.
//!
//! Replaces the fixed `auto` alias from the frontend with a real, server-side
//! selection: given the user's granted + enabled models and a light per-request
//! context (did it ship image attachments? what effort mode?), pick the best
//! available model WITHOUT any LLM classification call or provider round-trip.
//!
//! Selection rules (small rule table, not a model):
//!   * Capability compatibility — if the turn has image/vision attachments, only
//!     models that accept image input are eligible.
//!   * Tooling — for High/Ultra effort (which may delegate/plan/tool heavily),
//!     prefer models that advertise tool support.
//!   * Strengths are the primary axis — the DEFAULT variant is `auto`, which
//!     ranks on the model's admin-set strength score and treats speed and
//!     reliability as a BOUNDED bonus on top of it (see `variant_strength_mult`
//!     and the weight defaults): speed can reorder models whose strengths are
//!     close, but it can never invert a real strength gap. That is the whole
//!     calibration — Auto should not pick a strength-15 model just because it is
//!     quick when a strength-38 model that is nearly as fast is available.
//!   * `strong` is LEXICOGRAPHIC — it picks the highest strength score that
//!     actually works (provider configured, capability/context eligible) and
//!     never trades strength for speed. Speed/reliability only separate models
//!     with an *equal* strength score.
//!   * `fast` is speed + reliability first, strength nearly ignored.
//!   * Deterministic tie-break — `is_default`, then `sort_order`, then id.
//!
//! Only models the user is authorized for AND enabled are ever considered (the
//! caller must pass `models_for_user` output), and the async resolver additionally
//! drops candidates whose provider is not `Configured`. The frontend is never shown
//! the internal `provider/identifier`; `resolve` returns it only internally and the
//! caller exposes the friendly `display_name` in any UI.

use crate::models::Model;
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;

/// Runtime-tunable routing weights.  Values deliberately match the historical
/// constants below, so databases with no app_config rows behave identically
/// (the default profile is `auto`, strength-led with a bounded speed bonus).
///
/// Every field is admin-editable from the Auto tab. The router is deterministic
/// and pure: given the same models + context + config it always picks the same
/// model, so an administrator can reason about (and reproduce) any decision.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AutoRouterConfig {
    /// Global auto variant: `auto` (default; strength-led with a bounded speed
    /// bonus) | `strong` (highest strength score that works, speed ignored) |
    /// `fast` (speed + reliability first). This is what "Auto mode" picks as its
    /// primary weighting. Per-chat the user can override it via the model selector.
    ///
    /// The DEFAULT is `auto`: strength leads the score, but a fast model beats a
    /// slow one of roughly equal strength. `strong` is the explicit "spend the
    /// speed, give me the strongest model that actually works" choice. An admin
    /// can switch this to `strong` or `fast` here.
    #[serde(default = "default_variant")]
    pub effort_profile: String,
    /// Score added when the turn has image attachments and the model accepts them.
    pub vision_bonus: i64,
    /// Score added for any model that supports tool calling.
    pub tool_supported_bonus: i64,
    /// Score subtracted from a tool-less model on a high/ultra effort turn.
    pub tool_missing_penalty: i64,
    /// Score added for a model tagged fast/cheap on low/medium effort.
    pub fast_bonus: i64,
    /// Score added for a model tagged reasoning on high/ultra effort.
    pub reasoning_bonus: i64,
    /// Multiplier applied to `context_window / 1024` on high-effort turns.
    pub context_window_scale: i64,
    /// Cap on the context-window contribution.
    pub context_window_cap: i64,
    /// Score added for the catalog's default model.
    pub default_bonus: i64,
    /// Multiplier applied to the model's `sort_order` (subtracted).
    pub sort_order_scale: i64,
    /// Cap on the sort-order contribution.
    pub sort_order_cap: i64,
    /// Whether the default model gets its bonus.
    pub default_tiebreak: bool,
    /// Whether sort order participates in scoring.
    pub sort_tiebreak: bool,
    /// How many ranked candidates to consider for failover.
    pub candidate_count: i64,
    /// Whether to try the next candidate when the top one fails.
    pub failover_enabled: bool,
    /// Explicit `provider/identifier` used when nothing else is usable.
    pub fallback_model: String,

    // ---- Extended controls (all optional in stored JSON; defaults preserve
    // ---- the historical behaviour exactly). ----
    /// Per-effort overrides. When a key is present it REPLACES the global
    /// `effort_profile` for that effort level, so an administrator can make Low
    /// prefer speed while Ultra prefers reasoning.
    #[serde(default)]
    pub effort_profiles: EffortProfiles,
    /// Score added when the model's context window is at least
    /// `long_context_threshold` tokens (a "long context" preference).
    #[serde(default)]
    pub long_context_bonus: i64,
    /// Context-window size (tokens) that counts as "long context".
    #[serde(default = "default_long_context_threshold")]
    pub long_context_threshold: i64,
    /// Score added for a model that accepts image INPUT (vision) even when the
    /// turn has no images — a soft preference for multimodal models.
    #[serde(default)]
    pub vision_capable_bonus: i64,
    /// Score subtracted per unit of `sort_order` when `sort_tiebreak` is off but
    /// the administrator still wants a gentle ordering nudge.
    #[serde(default)]
    pub soft_sort_penalty: i64,
    /// Hard cap on how many models may be considered at all (0 = no cap).
    #[serde(default)]
    pub max_candidates: i64,
    /// When true, models whose provider is not currently configured are excluded
    /// from ranking entirely (rather than merely skipped at selection time).
    #[serde(default = "default_true")]
    pub require_configured_provider: bool,
    /// When true, a turn with images may fall back to a text-only model if no
    /// vision model is available (otherwise it errors instead of degrading).
    #[serde(default = "default_true")]
    pub allow_text_fallback_for_images: bool,
    /// When true, the router prefers the model the user most recently used
    /// successfully (stability over re-optimising every turn).
    #[serde(default)]
    pub prefer_recent_model: bool,
    /// Score added to the most recently used model when `prefer_recent_model`.
    #[serde(default)]
    pub recent_model_bonus: i64,
    /// When true, ties are broken by the model with the larger context window.
    #[serde(default = "default_true")]
    pub context_tiebreak: bool,
    /// When true, ties are broken by the model with the lower sort_order.
    #[serde(default = "default_true")]
    pub order_tiebreak: bool,

    // ---- Context limits ----
    /// When true, models whose context window cannot fit the turn (estimated
    /// prompt tokens + a reserved-output margin) are excluded from eligibility.
    /// A model with an unknown window is never excluded (cannot be judged), and
    /// when no estimate is available the gate is skipped entirely for the turn.
    #[serde(default = "default_true")]
    pub enforce_context_limits: bool,
    /// Output tokens reserved when checking whether a model's context window
    /// fits the turn. The prompt estimate plus this margin must fit the window.
    #[serde(default = "default_context_reserve_output")]
    pub context_reserve_output: i64,

    // ---- Measured (benchmarked) signals ----
    /// When true, the router adds contributions from `model_scores` — the
    /// automatic probe results (throughput, reliability). The static rules above
    /// still apply; measured scores are an additional layer, so a model with no
    /// probe data yet simply ranks by the rules as before. Strength is NOT part of
    /// the probe measure — it is only ever set manually by the admin on the model
    /// catalog row (`manual_strength`).
    #[serde(default = "default_true")]
    pub use_measured_scores: bool,
    /// Weight (points at score 100) for a model's manual strength. Strength is
    /// admin-set only (`manual_strength` on the catalog row); a model with no
    /// manual score counts as 0 for the strength axis. This is the primary axis:
    /// at the defaults one strength point is worth 5 score points, while a
    /// model's ENTIRE speed + reliability advantage is worth only 40 — so a
    /// strength gap of ~18 points (e.g. 15 vs 38) can never be bought back with
    /// speed.
    #[serde(default = "default_strength_weight")]
    pub strength_weight: i64,
    /// Weight (points at score 100) for a model's measured throughput. Deliberately
    /// small relative to `strength_weight`: speed reorders models of similar
    /// strength (which is what "Auto taking speed into account" means) but cannot
    /// promote a much weaker model over a stronger, nearly-as-fast one.
    #[serde(default = "default_speed_weight")]
    pub speed_weight: i64,
    /// Weight (points at score 100) for a model's measured reliability. A model
    /// that fails turns is punished by the failover machinery anyway, so this
    /// stays a subordinate signal next to strength.
    #[serde(default = "default_reliability_weight")]
    pub reliability_weight: i64,
    /// How far the preference layer (tags, tooling, context window, default and
    /// sort-order nudges) may shift a model's score, up or down. Bounded on
    /// purpose: the preference layer can break a near-tie, but it can never
    /// outvote the strength axis. The protected margin is
    /// `(speed_weight + reliability_weight + 2 × this) / (strength_weight / 100)`
    /// strength points — 18 at the defaults.
    #[serde(default = "default_secondary_bonus_cap")]
    pub secondary_bonus_cap: i64,
    /// Minimum number of probe samples before a measured score is trusted. A
    /// freshly probed model is not allowed to leapfrog proven ones on one lucky
    /// run.
    #[serde(default = "default_min_samples")]
    pub min_samples_for_measured: i64,
    /// Hard cap on the automatic context budget for routing (tokens). A model
    /// whose window cannot fit the turn under this limit is not eligible. Defaults
    /// to 500k tokens.
    #[serde(default = "default_context_limit")]
    pub context_limit_tokens: i64,
}

/// Per-effort profile overrides.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct EffortProfiles {
    #[serde(default)]
    pub low: Option<String>,
    #[serde(default)]
    pub medium: Option<String>,
    #[serde(default)]
    pub high: Option<String>,
    #[serde(default)]
    pub ultra: Option<String>,
}

fn default_long_context_threshold() -> i64 {
    32_768
}
fn default_strength_weight() -> i64 {
    500
}
fn default_speed_weight() -> i64 {
    25
}
fn default_reliability_weight() -> i64 {
    15
}
/// Cap on how much the preference layer may shift a score (see
/// `secondary_bonus_cap`). 25 in the same units as `strength_weight` — i.e. the
/// whole preference layer is worth at most 5 strength points either way.
fn default_secondary_bonus_cap() -> i64 {
    25
}
fn default_min_samples() -> i64 {
    3
}
fn default_true() -> bool {
    true
}
fn default_variant() -> String {
    "auto".to_string()
}
/// Default automatic context budget cap for routing (500k tokens).
fn default_context_limit() -> i64 {
    500_000
}
/// Output tokens set aside when judging whether a model's window fits the turn.
/// Mirrors the realistic reservation used by the credit layer (not the model's
/// full ceiling), so a legitimately-sized turn is never refused.
fn default_context_reserve_output() -> i64 {
    4_096
}

impl Default for AutoRouterConfig {
    fn default() -> Self {
        Self {
            effort_profile: default_variant(),
            vision_bonus: 60,
            tool_supported_bonus: 20,
            tool_missing_penalty: 200,
            fast_bonus: 80,
            reasoning_bonus: 100,
            context_window_scale: 1,
            context_window_cap: 64,
            default_bonus: 30,
            sort_order_scale: 1,
            sort_order_cap: 1000,
            default_tiebreak: true,
            sort_tiebreak: true,
            candidate_count: 3,
            failover_enabled: true,
            fallback_model: String::new(),
            effort_profiles: EffortProfiles::default(),
            long_context_bonus: 0,
            long_context_threshold: default_long_context_threshold(),
            vision_capable_bonus: 0,
            soft_sort_penalty: 0,
            max_candidates: 0,
            require_configured_provider: true,
            // NEVER silently send an image to a text-only model: if no vision
            // model is available, Auto must fail with a clear capability error
            // rather than degrading to a model that cannot see the image.
            allow_text_fallback_for_images: false,
            prefer_recent_model: false,
            recent_model_bonus: 0,
            context_tiebreak: true,
            order_tiebreak: true,
            enforce_context_limits: true,
            context_reserve_output: default_context_reserve_output(),
            use_measured_scores: true,
            strength_weight: default_strength_weight(),
            speed_weight: default_speed_weight(),
            reliability_weight: default_reliability_weight(),
            secondary_bonus_cap: default_secondary_bonus_cap(),
            min_samples_for_measured: default_min_samples(),
            context_limit_tokens: default_context_limit(),
        }
    }
}

impl AutoRouterConfig {
    pub fn validated(mut self) -> Result<Self, String> {
        // Accept the new three variant names, plus the legacy profile names
        // (balanced/reasoning) for databases saved under the old schema.
        self.effort_profile = match self.effort_profile.trim().to_lowercase().as_str() {
            "auto" | "strong" | "fast" => self.effort_profile.trim().to_lowercase(),
            "balanced" => "auto".to_string(),    // legacy alias
            "reasoning" => "strong".to_string(), // legacy alias
            _ => return Err("effort_profile must be auto, strong, or fast".into()),
        };
        for (name, value) in [
            ("vision_bonus", self.vision_bonus),
            ("tool_supported_bonus", self.tool_supported_bonus),
            ("tool_missing_penalty", self.tool_missing_penalty),
            ("fast_bonus", self.fast_bonus),
            ("reasoning_bonus", self.reasoning_bonus),
            ("context_window_scale", self.context_window_scale),
            ("context_window_cap", self.context_window_cap),
            ("default_bonus", self.default_bonus),
            ("sort_order_scale", self.sort_order_scale),
            ("sort_order_cap", self.sort_order_cap),
            ("long_context_bonus", self.long_context_bonus),
            ("long_context_threshold", self.long_context_threshold),
            ("vision_capable_bonus", self.vision_capable_bonus),
            ("soft_sort_penalty", self.soft_sort_penalty),
            ("max_candidates", self.max_candidates),
            ("recent_model_bonus", self.recent_model_bonus),
            ("context_reserve_output", self.context_reserve_output),
            ("strength_weight", self.strength_weight),
            ("speed_weight", self.speed_weight),
            ("reliability_weight", self.reliability_weight),
            ("secondary_bonus_cap", self.secondary_bonus_cap),
            ("min_samples_for_measured", self.min_samples_for_measured),
            ("context_limit_tokens", self.context_limit_tokens),
        ] {
            if !(-10_000..=10_000_000).contains(&value) {
                return Err(format!("{name} is out of range"));
            }
        }
        if self.context_window_scale < 0
            || self.sort_order_scale < 0
            || self.context_window_cap < 0
            || self.sort_order_cap < 0
            || self.long_context_threshold < 0
            || self.soft_sort_penalty < 0
            || self.max_candidates < 0
            || self.context_reserve_output < 0
            || self.context_limit_tokens < 0
        {
            return Err("scales, caps and thresholds must be non-negative".into());
        }
        if !(1..=100).contains(&self.candidate_count) {
            return Err("candidate_count must be between 1 and 100".into());
        }
        if !self.fallback_model.is_empty() && self.fallback_model.split_once('/').is_none() {
            return Err("fallback_model must be 'provider/identifier'".into());
        }
        // Per-effort overrides must be valid variant names when present.
        for (level, profile) in [
            ("low", &self.effort_profiles.low),
            ("medium", &self.effort_profiles.medium),
            ("high", &self.effort_profiles.high),
            ("ultra", &self.effort_profiles.ultra),
        ] {
            if let Some(p) = profile {
                let p = p.trim().to_lowercase();
                if !matches!(
                    p.as_str(),
                    "auto" | "strong" | "fast" | "balanced" | "reasoning"
                ) {
                    return Err(format!(
                        "effort_profiles.{level} must be auto, strong, or fast"
                    ));
                }
            }
        }
        Ok(self)
    }

    /// Load once per request.  Individual app_config rows are supported for
    /// migrations/operators; a complete JSON row takes precedence atomically.
    pub async fn load(db: &SqlitePool) -> Self {
        let json: Option<String> =
            sqlx::query_scalar("SELECT value FROM app_config WHERE key = 'auto_router_config'")
                .fetch_optional(db)
                .await
                .ok()
                .flatten();
        let mut cfg = if let Some(json) = json {
            serde_json::from_str::<Self>(&json).unwrap_or_default()
        } else {
            Self::default()
        };

        let rows: Vec<(String, String)> =
            sqlx::query_as("SELECT key, value FROM app_config WHERE key LIKE 'auto_%'")
                .fetch_all(db)
                .await
                .unwrap_or_default();
        for (key, value) in rows {
            match key.as_str() {
                "auto_effort_profile" => cfg.effort_profile = value,
                "auto_vision_bonus" => cfg.vision_bonus = value.parse().unwrap_or(cfg.vision_bonus),
                "auto_tool_supported_bonus" => {
                    cfg.tool_supported_bonus = value.parse().unwrap_or(cfg.tool_supported_bonus)
                }
                "auto_tool_missing_penalty" => {
                    cfg.tool_missing_penalty = value.parse().unwrap_or(cfg.tool_missing_penalty)
                }
                "auto_fast_bonus" => cfg.fast_bonus = value.parse().unwrap_or(cfg.fast_bonus),
                "auto_reasoning_bonus" => {
                    cfg.reasoning_bonus = value.parse().unwrap_or(cfg.reasoning_bonus)
                }
                "auto_context_window_scale" => {
                    cfg.context_window_scale = value.parse().unwrap_or(cfg.context_window_scale)
                }
                "auto_context_window_cap" => {
                    cfg.context_window_cap = value.parse().unwrap_or(cfg.context_window_cap)
                }
                "auto_default_bonus" => {
                    cfg.default_bonus = value.parse().unwrap_or(cfg.default_bonus)
                }
                "auto_sort_order_scale" => {
                    cfg.sort_order_scale = value.parse().unwrap_or(cfg.sort_order_scale)
                }
                "auto_sort_order_cap" => {
                    cfg.sort_order_cap = value.parse().unwrap_or(cfg.sort_order_cap)
                }
                "auto_default_tiebreak" => cfg.default_tiebreak = value == "true",
                "auto_sort_tiebreak" => cfg.sort_tiebreak = value == "true",
                "auto_candidate_count" => {
                    cfg.candidate_count = value.parse().unwrap_or(cfg.candidate_count)
                }
                "auto_failover_enabled" => cfg.failover_enabled = value == "true",
                "auto_fallback_model" => cfg.fallback_model = value,
                _ => {}
            }
        }
        cfg.validated().unwrap_or_default()
    }
}

/// Lightweight per-request context that steers model selection — gathered from the
/// existing request fields (attachments + effort mode + a light content signal);
/// never from an LLM call.
#[derive(Debug, Clone, Default)]
pub struct AutoContext {
    /// Whether this turn ships image/vision attachments (vision-capable models only).
    pub has_images: bool,
    /// "low" | "medium" | "high" | "ultra"
    pub effort: Option<String>,
    /// Per-request auto variant override: `auto` | `strong` | `fast`. When set it
    /// overrides the global `effort_profile` (and any per-effort override) — this
    /// is how the per-chat selector in the model dropdown steers routing. Omitted
    /// (None) uses the admin-configured default.
    pub auto_variant: Option<String>,
    /// Basic content signal: approximate prompt length in characters. Long inputs
    /// lean toward larger-context models; this is a cheap heuristic, never a
    /// classification call.
    pub prompt_chars: usize,
    /// Whether the prompt looks technical (code / math / analysis keywords). A
    /// soft preference for reasoning-class models.
    pub looks_technical: bool,
    /// Estimated prompt size in tokens (approximate, ~3.5 chars/token). Used by
    /// the context-limit eligibility gate; `0`/`None` means "unknown" and never
    /// excludes a model.
    pub estimated_prompt_tokens: Option<i64>,
    /// Measured benchmark scores keyed by `model_id`, loaded once per turn from
    /// `model_scores`. Empty when benchmarking has not run (the router then
    /// behaves exactly as before).
    pub measured: std::collections::HashMap<i64, MeasuredScore>,
}

/// A model's automatically measured benchmark score (0..100 per axis). Probes
/// measure ONLY speed (throughput) and reliability (completes vs fails) — the
/// "strength" axis is admin-set strength (`manual_strength` on the catalog row)
/// and is NOT measured by probes.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct MeasuredScore {
    /// Throughput score: output tokens per second on probe calls.
    pub speed: f64,
    /// Reliability score: how often the model completed a probe within the retry
    /// budget without an error.
    pub reliability: f64,
    /// Number of probe samples behind these numbers.
    pub samples: i64,
}

impl MeasuredScore {
    /// Whether this score has enough samples to be trusted for routing: at
    /// least one sample, and at least `min_samples` when that is positive.
    pub fn is_trusted(&self, min_samples: i64) -> bool {
        self.samples >= min_samples.max(1)
    }
}

/// Cheap keyword scan to tell a technical prompt from a casual one. Deliberately
/// simple and deterministic — it only nudges the existing scoring, never decides.
pub fn looks_technical(text: &str) -> bool {
    let lower = text.to_lowercase();
    const SIGNALS: &[&str] = &[
        "code",
        "function",
        "class ",
        "compile",
        "debug",
        "error",
        "stack trace",
        "algorithm",
        "implement",
        "refactor",
        "sql",
        "regex",
        "api",
        "json",
        "prove",
        "theorem",
        "integral",
        "derivative",
        "matrix",
        "equation",
        "analyze",
        "analysis",
        "calculate",
        "derive",
        "optimize",
        "complexity",
        "```",
        "fn ",
        "def ",
        "const ",
        "import ",
        "async ",
    ];
    SIGNALS.iter().any(|s| lower.contains(s))
}

fn effort_is_high(effort: Option<&str>) -> bool {
    matches!(effort, Some("high" | "ultra"))
}

/// Does this model accept image input (vision / image understanding)?
fn accepts_images(m: &Model) -> bool {
    m.accepts_image_input()
}

/// Is this model advertised as a "fast" (low-latency) pick?
fn is_fast(m: &Model) -> bool {
    tag_set(&m.capabilities).iter().any(|t| {
        matches!(
            t.to_lowercase().as_str(),
            "fast" | "speedy" | "quick" | "cheap" | "low-latency"
        )
    })
}

/// Is this model advertised as a "reasoning/quality" class pick?
fn is_reasoning(m: &Model) -> bool {
    tag_set(&m.capabilities).iter().any(|t| {
        matches!(
            t.to_lowercase().as_str(),
            "reasoning" | "reasoner" | "powerful" | "smart" | "premium" | "flagship" | "deep"
        )
    })
}

/// Split the `capabilities` field into a normalized tag set (comma/space/`;`-separated).
fn tag_set(s: &str) -> Vec<String> {
    s.split(|c: char| ",; |".contains(c))
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(String::from)
        .collect()
}

/// Rank the given (already granted + enabled) models best-to-worst for this context.
/// Deterministic and pure (unit-testable).
pub fn rank<'a>(models: &'a [Model], ctx: &AutoContext) -> Vec<&'a Model> {
    rank_with_config(models, ctx, &AutoRouterConfig::default())
}

pub fn rank_with_config<'a>(
    models: &'a [Model],
    ctx: &AutoContext,
    cfg: &AutoRouterConfig,
) -> Vec<&'a Model> {
    rank_ordered(models, ctx, cfg, &[])
}

/// Rank, breaking ties by an administrator priority order (`priority` is the
/// approved Auto list's model ids, highest priority first).
///
/// This is what the chat path uses when an approved Auto list exists: the list
/// defines *which* models are candidates and *how ties are settled*, but the
/// active variant still decides the ordering — otherwise admin priority alone
/// would override strength calibration and Auto would pick whatever the list
/// happened to put first, however weak the model.
pub fn rank_with_priority<'a>(
    models: &'a [Model],
    ctx: &AutoContext,
    cfg: &AutoRouterConfig,
    priority: &[i64],
) -> Vec<&'a Model> {
    rank_ordered(models, ctx, cfg, priority)
}

fn rank_ordered<'a>(
    models: &'a [Model],
    ctx: &AutoContext,
    cfg: &AutoRouterConfig,
    priority: &[i64],
) -> Vec<&'a Model> {
    let mut eligible: Vec<&Model> = models.iter().collect();

    // Hard cap on how many models may be considered (0 = no cap).
    if cfg.max_candidates > 0 {
        eligible.truncate(cfg.max_candidates as usize);
    }

    // Capability compatibility: a vision turn only accepts image-capable models.
    if ctx.has_images {
        let vision: Vec<&Model> = eligible
            .iter()
            .copied()
            .filter(|m| accepts_images(m))
            .collect();
        if !vision.is_empty() {
            eligible = vision;
        } else if !cfg.allow_text_fallback_for_images {
            // No vision model available and degradation is disabled: return an
            // empty ranking so the caller reports a clear capability error.
            return Vec::new();
        }
        // Otherwise fall through with the whole list (degrade to whatever the
        // user has — their provider will reject/handle it) rather than erroring
        // out or exposing a hidden model.
    }

    // Context limits: a model whose window cannot fit the turn (estimated prompt
    // tokens + a reserved-output margin) is not eligible. A model with an unknown
    // window is never excluded (it cannot be judged). If every model is too small,
    // the gate degrades to the largest-window models rather than failing the turn
    // — a too-small model is better than no model, and the provider will handle
    // any overflow.
    if cfg.enforce_context_limits {
        if let Some(needed) = ctx.estimated_prompt_tokens.filter(|t| *t > 0) {
            // The turn can never be larger than the automatic context budget cap
            // (default 500k tokens). If the request needs more than that, cap the
            // "required" window at the budget so routing still works sensibly.
            let budget_limit = if cfg.context_limit_tokens > 0 {
                cfg.context_limit_tokens
            } else {
                i64::MAX
            };
            let required = (needed + cfg.context_reserve_output).min(budget_limit);
            // A model whose own window exceeds the budget is treated as fitting the
            // whole budget (we never need more than the cap), and a model whose
            // window is below `required` is excluded.
            let fits: Vec<&Model> = eligible
                .iter()
                .copied()
                .filter(|m| {
                    m.context_window.is_none_or(|w| {
                        let effective_window = w.min(budget_limit);
                        effective_window >= required || w >= budget_limit
                    })
                })
                .collect();
            if !fits.is_empty() {
                eligible = fits;
            } else {
                // Nothing fits: keep the largest-window model(s) so the turn can
                // still run. Truncate-flagged behavior is handled downstream.
                if let Some(largest) = eligible.iter().map(|m| m.context_window.unwrap_or(0)).max()
                {
                    let best_fit: Vec<&Model> = eligible
                        .iter()
                        .copied()
                        .filter(|m| m.context_window.unwrap_or(0) == largest)
                        .collect();
                    if !best_fit.is_empty() {
                        eligible = best_fit;
                    }
                }
            }
        }
    }

    if eligible.is_empty() {
        eligible = models.iter().collect();
    }

    // Sort by the deterministic comparison key (higher = preferred). Under
    // `strong` the key's primary component is the raw strength score, so the
    // highest-strength model that is eligible always wins.
    eligible.sort_by(|a, b| {
        let (pa, sa) = rank_key(a, ctx, cfg);
        let (pb, sb) = rank_key(b, ctx, cfg);
        pb.cmp(&pa)
            .then_with(|| sb.cmp(&sa))
            .then_with(|| {
                if cfg.context_tiebreak {
                    b.context_window
                        .unwrap_or(0)
                        .cmp(&a.context_window.unwrap_or(0))
                } else {
                    std::cmp::Ordering::Equal
                }
            })
            .then_with(|| {
                if cfg.order_tiebreak {
                    a.sort_order.cmp(&b.sort_order)
                } else {
                    std::cmp::Ordering::Equal
                }
            })
            // Administrator priority settles remaining ties (models the admin
            // did not list sort after the listed ones, in id order).
            .then_with(|| priority_rank(a, priority).cmp(&priority_rank(b, priority)))
            .then_with(|| a.id.cmp(&b.id))
    });
    eligible
}

/// Position of a model in the administrator priority list; unlisted models sort
/// after every listed one.
fn priority_rank(m: &Model, priority: &[i64]) -> usize {
    priority
        .iter()
        .position(|id| *id == m.id)
        .unwrap_or(usize::MAX)
}

/// The effective variant for this turn. Resolution order: a per-request
/// `auto_variant` wins (the per-chat selector), then a per-effort override, then
/// the global `effort_profile`. Normalizes legacy names to the three variants.
fn effective_profile(cfg: &AutoRouterConfig, ctx: &AutoContext) -> String {
    if let Some(v) = ctx.auto_variant.as_deref() {
        return normalize_variant(v);
    }
    let override_profile = match ctx.effort.as_deref() {
        Some("low") => cfg.effort_profiles.low.as_deref(),
        Some("medium") => cfg.effort_profiles.medium.as_deref(),
        Some("high") => cfg.effort_profiles.high.as_deref(),
        Some("ultra") => cfg.effort_profiles.ultra.as_deref(),
        _ => None,
    };
    override_profile
        .map(normalize_variant)
        .unwrap_or_else(|| normalize_variant(&cfg.effort_profile))
}

/// Normalize a variant/profile name to one of the three (`auto`/`strong`/`fast`),
/// mapping the legacy `balanced`/`reasoning` names onto them.
fn normalize_variant(v: &str) -> String {
    match v.trim().to_lowercase().as_str() {
        "balanced" => "auto".to_string(),
        "reasoning" => "strong".to_string(),
        other => other.to_string(),
    }
}

/// The model's strength axis: its admin-set manual strength, or 0 when unset.
/// Strength is always manual-only in this design.
fn manual_strength(m: &Model) -> f64 {
    m.manual_strength.unwrap_or(0.0).clamp(0.0, 100.0)
}

/// A comparable readiness score for one candidate under this context.
///
/// The score has three layers, in decreasing authority:
///
/// 1. **Strength** — the admin-set `manual_strength`, weighted by
///    `strength_weight` (500 by default, so 1 strength point = 5 score points).
/// 2. **Measured speed + reliability** — probe results weighted by
///    `speed_weight` / `reliability_weight`. Together they are worth at most
///    40 points (8 strength points) at the defaults: enough to reorder models
///    of *similar* strength — which is what "Auto also takes speed into
///    account" means — never enough to promote a much weaker model.
/// 3. **Preferences** — tags, tooling, context window, default and sort-order
///    nudges, compressed to ±`secondary_bonus_cap` (25 at the defaults = 5
///    strength points each way) so the heuristic layer can break a near-tie but
///    never outvote capability.
///
/// The resulting protected margin is
/// `(speed_weight + reliability_weight + 2 × secondary_bonus_cap) / (strength_weight / 100)`
/// strength points — **18 at the defaults**. Two models further apart than that
/// can never be reordered by speed or preferences; inside that band, speed
/// decides. A capability penalty (`tool_missing_penalty` on a high/ultra effort
/// turn) is applied after the clamp because it is a functional requirement, not
/// a preference.
fn score_with_config(m: &Model, ctx: &AutoContext, cfg: &AutoRouterConfig) -> i64 {
    let variant = effective_profile(cfg, ctx);
    let fast_profile = variant == "fast";

    // --- 1. Strength axis = admin-set manual strength (0 when unset). ---
    let strength = manual_strength(m);
    let strength_contrib =
        (strength / 100.0 * cfg.strength_weight as f64 * variant_strength_mult(&variant)) as i64;

    // --- 2. Speed + reliability from probes (trusted once enough samples). ---
    let (speed_contrib, rel_contrib) = if cfg.use_measured_scores {
        match ctx.measured.get(&m.id) {
            Some(ms) if ms.is_trusted(cfg.min_samples_for_measured) => {
                let spd = (ms.speed / 100.0
                    * cfg.speed_weight as f64
                    * variant_speed_mult(&variant)) as i64;
                let rel = (ms.reliability / 100.0
                    * cfg.reliability_weight as f64
                    * variant_reliability_mult(&variant)) as i64;
                (spd, rel)
            }
            _ => (0, 0),
        }
    } else {
        (0, 0)
    };

    // --- 3. Preferences (bounded, see `secondary_bonus_cap`). ---
    let mut pref = 0i64;
    if m.supports_tools {
        pref += cfg.tool_supported_bonus;
    }
    if fast_profile {
        // `fast` rewards speed tags and ignores the reasoning-class bonus.
        if is_fast(m) {
            pref += cfg.fast_bonus;
        }
    } else {
        if is_reasoning(m) {
            pref += cfg.reasoning_bonus;
        }
        if let Some(w) = m.context_window {
            pref += ((w / 1024).max(0) * cfg.context_window_scale).min(cfg.context_window_cap);
        }
        if is_fast(m) {
            pref += cfg.fast_bonus;
        }
    }
    // Basic-content heuristic (never an LLM call): a long or technical prompt is
    // a soft preference for a reasoning-class / larger-context model.
    if ctx.looks_technical || ctx.prompt_chars >= 2_000 {
        if is_reasoning(m) {
            pref += cfg.reasoning_bonus;
        }
        if let Some(w) = m.context_window {
            pref += ((w / 1024).max(0) * cfg.context_window_scale).min(cfg.context_window_cap);
        }
    }
    // Long-context preference (independent of variant).
    if cfg.long_context_bonus != 0 {
        if let Some(w) = m.context_window {
            if w >= cfg.long_context_threshold {
                pref += cfg.long_context_bonus;
            }
        }
    }
    // Soft preference for multimodal models even without images this turn.
    if cfg.vision_capable_bonus != 0 && accepts_images(m) {
        pref += cfg.vision_capable_bonus;
    }
    // Vision capability bonus when the turn explicitly needs it.
    if ctx.has_images && accepts_images(m) {
        pref += cfg.vision_bonus;
    }
    // Default + sort-order tie-breakers.
    if cfg.default_tiebreak && m.is_default {
        pref += cfg.default_bonus;
    }
    if cfg.sort_tiebreak {
        pref -= m.sort_order.min(cfg.sort_order_cap).max(0) * cfg.sort_order_scale;
    } else if cfg.soft_sort_penalty != 0 {
        pref -= m.sort_order.max(0) * cfg.soft_sort_penalty;
    }
    let cap = (cfg.secondary_bonus_cap.max(0) as f64 * variant_preference_mult(&variant)) as i64;
    let pref = soft_cap(pref, cap);

    let mut s = strength_contrib + speed_contrib + rel_contrib + pref;

    // Tooling matters most for high-effort agentic turns; this one is a hard
    // functional penalty rather than a preference, so it sits outside the cap.
    if effort_is_high(ctx.effort.as_deref()) && !m.supports_tools {
        s -= cfg.tool_missing_penalty;
    }
    s
}

/// Compress a raw preference sum into `[-cap, cap]` while staying strictly
/// monotone in the raw value: `cap * raw / (cap + |raw|)`.
///
/// A plain clamp would be wrong here — most models collect the same tag and
/// tooling bonuses, so clamping flattened them all to an identical `+cap` and
/// destroyed the preference layer's ability to discriminate at all. This curve
/// is near-linear for small sums (cheap distinctions survive) and saturating
/// for large ones, so the total preference shift can never exceed `cap` points
/// — which is what keeps the heuristic layer from outvoting strength.
fn soft_cap(raw: i64, cap: i64) -> i64 {
    if cap <= 0 {
        return 0;
    }
    let magnitude = raw.saturating_abs();
    let numerator = cap.saturating_mul(raw);
    let denominator = cap.saturating_add(magnitude);
    if denominator == 0 {
        0
    } else {
        numerator / denominator
    }
}

/// The comparison key used to order candidates, highest first:
/// `(primary, secondary)`.
///
/// * `strong` is **lexicographic**: the primary key is the model's own strength
///   score, so the highest-strength model that is eligible always wins and speed
///   can never buy a strength gap back. A model that is missing a capability the
///   turn requires (no tool calling on a high/ultra effort turn) is demoted out
///   of the top tier, because "works" includes "can actually serve this turn".
///   Speed/reliability/preferences only separate models of *equal* strength.
/// * `auto` and `fast` use the blended score from [`score_with_config`] as the
///   primary key (strength-led for `auto`, speed-led for `fast`).
fn rank_key(m: &Model, ctx: &AutoContext, cfg: &AutoRouterConfig) -> (i64, i64) {
    let score = score_with_config(m, ctx, cfg);
    if effective_profile(cfg, ctx) == "strong" {
        // Strength in 1/1000ths so the blended score remains a finer tie-break.
        let mut strength_key = (manual_strength(m) * 1_000.0).round() as i64;
        if effort_is_high(ctx.effort.as_deref()) && !m.supports_tools {
            // Functional demotion: a tool-less model cannot serve an agentic
            // high/ultra turn, so it drops below every tool-capable candidate
            // regardless of strength.
            strength_key -= 1_000_000;
        }
        (strength_key, score)
    } else {
        (score, 0)
    }
}

/// Variant multiplier on the strength axis. `fast` discounts strength hard so
/// throughput dominates there; `auto` and `strong` keep it at full weight
/// (`strong` ranks by strength lexicographically, see [`rank_key`]).
fn variant_strength_mult(variant: &str) -> f64 {
    match variant {
        "fast" => 0.15,
        _ => 1.0,
    }
}

/// Variant multiplier on the speed axis: `fast` doubles it, others keep it at
/// weight. Under the `auto` default the speed axis is bounded by
/// `speed_weight`, so this cannot turn a much weaker model into the pick.
fn variant_speed_mult(variant: &str) -> f64 {
    match variant {
        "fast" => 2.0,
        _ => 1.0,
    }
}

/// Variant multiplier on the reliability axis (mirrors the speed multiplier).
fn variant_reliability_mult(variant: &str) -> f64 {
    match variant {
        "fast" => 2.0,
        _ => 1.0,
    }
}

/// Variant multiplier on the preference-layer cap: `fast` doubles the room the
/// tag/tooling/window nudges get, `auto` and `strong` keep the default.
fn variant_preference_mult(variant: &str) -> f64 {
    match variant {
        "fast" => 2.0,
        _ => 1.0,
    }
}

/// Resolve the single best internal model reference for this Auto turn, given the
/// user's granted+enabled models and a provider-availability filter (closure).
///
/// `provider_available: fn(&str) -> bool` reports whether a provider key is usable
/// right now (Configured). Candidates whose provider is unavailable are skipped.
/// Returns `None` if nothing is usable — the caller then falls back to the user's
/// fixed default model (today's behavior).
pub fn best<'a>(
    models: &'a [Model],
    ctx: &AutoContext,
    provider_available: &dyn Fn(&str) -> bool,
) -> Option<&'a Model> {
    best_with_config(
        models,
        ctx,
        provider_available,
        &AutoRouterConfig::default(),
    )
}

pub fn best_with_config<'a>(
    models: &'a [Model],
    ctx: &AutoContext,
    provider_available: &dyn Fn(&str) -> bool,
    cfg: &AutoRouterConfig,
) -> Option<&'a Model> {
    let limit = if cfg.failover_enabled {
        cfg.candidate_count as usize
    } else {
        1
    };
    rank_with_config(models, ctx, cfg)
        .into_iter()
        .take(limit)
        .find(|m| provider_available(&m.provider))
}

/// The ranked list of internal `provider/identifier` refs for this Auto turn,
/// used as the deterministic failover candidate list (top candidate first).
pub fn candidate_refs(models: &[Model], ctx: &AutoContext, top_n: usize) -> Vec<String> {
    candidate_refs_with_config(models, ctx, top_n, &AutoRouterConfig::default())
}

pub fn candidate_refs_with_config(
    models: &[Model],
    ctx: &AutoContext,
    top_n: usize,
    cfg: &AutoRouterConfig,
) -> Vec<String> {
    rank_with_config(models, ctx, cfg)
        .into_iter()
        .take(top_n)
        .map(|m| format!("{}/{}", m.provider, m.model_identifier))
        .collect()
}

/// The friendly display name for a resolved model (for UI); never a provider id.
pub fn friendly_name(m: &Model) -> String {
    m.display_name.clone()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[allow(clippy::too_many_arguments)]
    fn model(
        id: i64,
        provider: &str,
        ident: &str,
        display: &str,
        caps: &str,
        tools: bool,
        default: bool,
        sort: i64,
        window: Option<i64>,
        image_input: bool,
        manual_strength: Option<f64>,
    ) -> Model {
        Model {
            id,
            provider: provider.to_string(),
            model_identifier: ident.to_string(),
            display_name: display.to_string(),
            enabled: true,
            capabilities: caps.to_string(),
            context_window: window,
            max_output_tokens: None,
            endpoint_operation: "chat".to_string(),
            input_modalities: if image_input {
                "[\"text\",\"image\"]".to_string()
            } else {
                "[\"text\"]".to_string()
            },
            output_modalities: "[\"text\"]".to_string(),
            supports_streaming: true,
            supports_tools: tools,
            is_default: default,
            sort_order: sort,
            provider_metadata: None,
            endpoint_operations: "[\"chat\"]".to_string(),
            manual_strength,
        }
    }

    fn fast(id: i64, sort: i64) -> Model {
        model(
            id,
            "logfare",
            &format!("fast-{id}"),
            &format!("Fast {id}"),
            "fast,chat",
            true,
            false,
            sort,
            None,
            false,
            Some(60.0),
        )
    }
    fn reasoning(id: i64, sort: i64) -> Model {
        model(
            id,
            "logfare",
            &format!("deep-{id}"),
            &format!("Deep {id}"),
            "reasoning,chat",
            true,
            false,
            sort,
            Some(32768),
            false,
            Some(95.0),
        )
    }
    fn vision(id: i64, sort: i64) -> Model {
        model(
            id,
            "logfare",
            &format!("see-{id}"),
            &format!("See {id}"),
            "chat",
            true,
            false,
            sort,
            Some(16384),
            true,
            Some(70.0),
        )
    }

    fn measured(
        id: i64,
        speed: f64,
        reliability: f64,
        samples: i64,
    ) -> HashMap<i64, MeasuredScore> {
        let mut h = HashMap::new();
        h.insert(
            id,
            MeasuredScore {
                speed,
                reliability,
                samples,
            },
        );
        h
    }

    #[test]
    fn strong_variant_prefers_high_manual_strength() {
        let weak = fast(1, 1);
        let strong = reasoning(2, 2);
        let models = vec![weak, strong];
        let ctx = AutoContext {
            has_images: false,
            effort: Some("medium".into()),
            ..Default::default()
        };
        let cfg = AutoRouterConfig {
            effort_profile: "strong".into(),
            ..Default::default()
        };
        assert_eq!(
            rank_with_config(&models, &ctx, &cfg)[0].model_identifier,
            "deep-2"
        );
    }

    #[test]
    fn fast_variant_prefers_speed_reliability_over_strength() {
        let a = fast(1, 1);
        let b = reasoning(2, 2);
        let models = vec![a, b];
        let mut measured_map = HashMap::new();
        measured_map.insert(
            1,
            MeasuredScore {
                speed: 100.0,
                reliability: 100.0,
                samples: 10,
            },
        );
        measured_map.insert(
            2,
            MeasuredScore {
                speed: 5.0,
                reliability: 5.0,
                samples: 10,
            },
        );
        let ctx = AutoContext {
            has_images: false,
            effort: Some("medium".into()),
            measured: measured_map,
            ..Default::default()
        };
        let cfg = AutoRouterConfig {
            effort_profile: "fast".into(),
            ..Default::default()
        };
        assert_eq!(
            rank_with_config(&models, &ctx, &cfg)[0].model_identifier,
            "fast-1"
        );
    }

    #[test]
    fn auto_variant_keeps_strength_authoritative() {
        let pure_strength = model(
            1,
            "logfare",
            "ps",
            "PS",
            "reasoning,chat",
            true,
            false,
            2,
            Some(32768),
            false,
            Some(100.0),
        );
        let balanced = model(
            2,
            "logfare",
            "bal",
            "BAL",
            "chat",
            true,
            false,
            1,
            Some(16384),
            false,
            Some(80.0),
        );
        let models = vec![pure_strength, balanced];
        let mut measured_map = HashMap::new();
        // `ps` is the strongest model but slow + flaky; `bal` is weaker but fast
        // + reliable. Under the DEFAULT `auto` profile the 20-point strength gap
        // must still decide it — speed buys 58 points here, but the strength gap
        // is worth 100, and the protected margin is 33.
        measured_map.insert(
            1,
            MeasuredScore {
                speed: 10.0,
                reliability: 20.0,
                samples: 10,
            },
        );
        measured_map.insert(
            2,
            MeasuredScore {
                speed: 90.0,
                reliability: 90.0,
                samples: 10,
            },
        );
        let ctx = AutoContext {
            measured: measured_map,
            ..Default::default()
        };
        // `AutoRouterConfig::default()` is the `auto` profile.
        let cfg = AutoRouterConfig::default();
        assert_eq!(cfg.effort_profile, "auto");
        assert_eq!(
            rank_with_config(&models, &ctx, &cfg)[0].model_identifier,
            "ps",
            "a 20-point strength gap must not be bought back with speed"
        );
    }

    #[test]
    fn auto_default_lets_strength_lead_without_ignoring_speed() {
        // The user's calibration case: a strength-15 model that is fast must NOT
        // beat a strength-38 model that is nearly as fast. But the same speed
        // bonus must still be able to reorder two models of NEARLY EQUAL
        // strength, otherwise Auto would just be `strong`.
        let weak_fast = model(
            1,
            "logfare",
            "weak-fast",
            "WEAK-FAST",
            "fast,chat",
            true,
            false,
            2,
            Some(16384),
            false,
            Some(15.0),
        );
        let strong_slower = model(
            2,
            "logfare",
            "strong-slower",
            "STRONG-SLOWER",
            "chat",
            true,
            false,
            2,
            Some(16384),
            false,
            Some(38.0),
        );
        let models = vec![weak_fast, strong_slower];
        let mut measured_map = HashMap::new();
        // The weak model is 2x faster and more reliable; the strong model is only
        // fractionally slower — "almost as fast".
        measured_map.insert(
            1,
            MeasuredScore {
                speed: 88.0,
                reliability: 90.0,
                samples: 10,
            },
        );
        measured_map.insert(
            2,
            MeasuredScore {
                speed: 82.0,
                reliability: 90.0,
                samples: 10,
            },
        );
        let ctx = AutoContext {
            measured: measured_map,
            ..Default::default()
        };
        let cfg = AutoRouterConfig::default();
        assert_eq!(cfg.effort_profile, "auto");
        assert_eq!(
            rank_with_config(&models, &ctx, &cfg)[0].model_identifier,
            "strong-slower",
            "a 23-point strength gap must beat a 6-point speed edge"
        );
    }

    #[test]
    fn default_profile_is_strength_led() {
        // The default Auto profile is `auto`: strength leads, but a much weaker
        // (yet far faster and more reliable) model must NOT outrank a strong one.
        let weak_fast = model(
            1,
            "logfare",
            "weak",
            "WEAK",
            "fast,chat",
            true,
            false,
            1,
            Some(1024),
            false,
            Some(20.0),
        );
        let strong = model(
            2,
            "logfare",
            "strong",
            "STRONG",
            "chat",
            true,
            false,
            2,
            Some(8192),
            false,
            Some(95.0),
        );
        let models = vec![weak_fast.clone(), strong.clone()];
        let mut measured_map = HashMap::new();
        measured_map.insert(
            1,
            MeasuredScore {
                speed: 100.0,
                reliability: 100.0,
                samples: 10,
            },
        );
        measured_map.insert(
            2,
            MeasuredScore {
                speed: 5.0,
                reliability: 5.0,
                samples: 10,
            },
        );
        let ctx = AutoContext {
            measured: measured_map,
            ..Default::default()
        };
        // `AutoRouterConfig::default()` is the `auto` profile.
        let cfg = AutoRouterConfig::default();
        assert_eq!(cfg.effort_profile, "auto");
        let ranked = rank_with_config(&models, &ctx, &cfg);
        // Strongest model wins: strength must outweigh a 95-point speed edge.
        assert_eq!(ranked[0].model_identifier, "strong");
    }

    #[test]
    fn strong_picks_the_highest_strength_that_works() {
        // `strong` is lexicographic: the highest strength wins even when the
        // runner-up is dramatically faster and more reliable. Nothing about speed
        // can buy a strength gap back in this variant.
        let low = model(
            1,
            "logfare",
            "low",
            "LOW",
            "fast,chat",
            true,
            false,
            1,
            Some(16384),
            false,
            Some(64.0),
        );
        let high = model(
            2,
            "logfare",
            "high",
            "HIGH",
            "chat",
            true,
            false,
            2,
            Some(8192),
            false,
            Some(64.5),
        );
        let models = vec![low, high];
        let mut measured_map = HashMap::new();
        measured_map.insert(
            1,
            MeasuredScore {
                speed: 100.0,
                reliability: 100.0,
                samples: 10,
            },
        );
        measured_map.insert(
            2,
            MeasuredScore {
                speed: 1.0,
                reliability: 1.0,
                samples: 10,
            },
        );
        let ctx = AutoContext {
            measured: measured_map,
            ..Default::default()
        };
        let cfg = AutoRouterConfig {
            effort_profile: "strong".into(),
            ..Default::default()
        };
        assert_eq!(
            rank_with_config(&models, &ctx, &cfg)[0].model_identifier,
            "high"
        );
        // Under the default `auto` profile the same 0.5-point strength edge is NOT
        // enough to beat a perfect speed/reliability score — that is the whole
        // difference between the two variants.
        let cfg_auto = AutoRouterConfig::default();
        assert_eq!(
            rank_with_config(&models, &ctx, &cfg_auto)[0].model_identifier,
            "low"
        );
    }

    #[test]
    fn strong_treats_unset_strength_as_zero() {
        let unset = model(
            1,
            "logfare",
            "none",
            "NONE",
            "fast,chat",
            true,
            false,
            1,
            None,
            false,
            None,
        );
        let set = model(
            2,
            "logfare",
            "set",
            "SET",
            "fast,chat",
            true,
            false,
            2,
            None,
            false,
            Some(90.0),
        );
        let models = vec![unset, set];
        let mut measured_map = HashMap::new();
        measured_map.insert(
            1,
            MeasuredScore {
                speed: 100.0,
                reliability: 100.0,
                samples: 10,
            },
        );
        measured_map.insert(
            2,
            MeasuredScore {
                speed: 20.0,
                reliability: 20.0,
                samples: 10,
            },
        );
        let ctx = AutoContext {
            measured: measured_map,
            ..Default::default()
        };
        let cfg = AutoRouterConfig {
            effort_profile: "strong".into(),
            ..Default::default()
        };
        assert_eq!(
            rank_with_config(&models, &ctx, &cfg)[0].model_identifier,
            "set"
        );
    }

    #[test]
    fn image_turn_restricts_to_vision_capable() {
        let text = fast(1, 1);
        let see = vision(2, 2);
        let models = vec![text, see];
        let ctx = AutoContext {
            has_images: true,
            effort: Some("medium".into()),
            ..Default::default()
        };
        let ranked = rank(&models, &ctx);
        assert_eq!(ranked[0].model_identifier, "see-2");
        assert_eq!(ranked.len(), 1);
    }

    #[test]
    fn image_turn_with_no_vision_model_returns_empty_not_text_fallback() {
        // Only a text-only model is available, but the turn carries an image.
        // Auto must NOT silently route it to the text model — it returns an empty
        // ranking so the caller reports a clear capability error.
        let models = vec![fast(1, 1)];
        let ctx = AutoContext {
            has_images: true,
            effort: Some("medium".into()),
            ..Default::default()
        };
        let ranked = rank(&models, &ctx);
        assert!(
            ranked.is_empty(),
            "a vision turn must never select a text-only model"
        );
    }

    #[test]
    fn best_skips_unavailable_providers() {
        let mut models = vec![fast(1, 1), reasoning(2, 2)];
        models[1].provider = "freeinference".to_string();
        let ctx = AutoContext {
            has_images: false,
            effort: Some("low".into()),
            ..Default::default()
        };
        let b = best(&models, &ctx, &|p| p != "logfare");
        assert_eq!(b.unwrap().provider, "freeinference");
    }

    #[test]
    fn best_returns_none_when_all_unavailable() {
        let models = vec![fast(1, 1)];
        assert!(best(&models, &AutoContext::default(), &|_| false).is_none());
    }

    #[test]
    fn approved_priority_list_still_ranks_by_strength() {
        // The admin-approved Auto list chooses the candidates and settles ties,
        // but it must NOT override the strength calibration: a weak model cannot
        // win just because the admin listed it first.
        let weak_first = model(
            1,
            "logfare",
            "weak-listed-first",
            "WEAK",
            "fast,chat",
            true,
            false,
            1,
            Some(16384),
            false,
            Some(15.0),
        );
        let strong_second = model(
            2,
            "logfare",
            "strong-listed-second",
            "STRONG",
            "chat",
            true,
            false,
            1,
            Some(16384),
            false,
            Some(38.0),
        );
        let models = vec![weak_first, strong_second];
        let mut measured_map = HashMap::new();
        measured_map.insert(
            1,
            MeasuredScore {
                speed: 88.0,
                reliability: 90.0,
                samples: 10,
            },
        );
        measured_map.insert(
            2,
            MeasuredScore {
                speed: 82.0,
                reliability: 90.0,
                samples: 10,
            },
        );
        let ctx = AutoContext {
            measured: measured_map,
            ..Default::default()
        };
        let cfg = AutoRouterConfig::default();
        // Priority lists the weak model first: [1, 2].
        let ranked = rank_with_priority(&models, &ctx, &cfg, &[1, 2]);
        assert_eq!(
            ranked[0].model_identifier, "strong-listed-second",
            "priority must not promote a much weaker model over a stronger one"
        );
        // Priority still settles a genuine tie: two models identical on every
        // scored axis (strength, speed, reliability, window, sort order) order by
        // the approved list, and only by it.
        let a = model(
            3,
            "logfare",
            "tie-a",
            "TIE-A",
            "chat",
            true,
            false,
            1,
            Some(16384),
            false,
            Some(38.0),
        );
        let b = model(
            4,
            "logfare",
            "tie-b",
            "TIE-B",
            "chat",
            true,
            false,
            1,
            Some(16384),
            false,
            Some(38.0),
        );
        let tied = vec![a, b];
        let mut tied_measured = HashMap::new();
        for id in [3, 4] {
            tied_measured.insert(
                id,
                MeasuredScore {
                    speed: 85.0,
                    reliability: 90.0,
                    samples: 10,
                },
            );
        }
        let tied_ctx = AutoContext {
            measured: tied_measured,
            ..Default::default()
        };
        assert_eq!(
            rank_with_priority(&tied, &tied_ctx, &cfg, &[3, 4])[0].model_identifier,
            "tie-a",
            "the approved list breaks a real tie"
        );
        assert_eq!(
            rank_with_priority(&tied, &tied_ctx, &cfg, &[4, 3])[0].model_identifier,
            "tie-b",
            "reordering the approved list flips a real tie"
        );
    }

    #[test]
    fn soft_cap_is_monotone_and_bounded() {
        // The preference layer must stay bounded (so it cannot outvote strength)
        // without flattening distinct preference sums into one value.
        assert_eq!(soft_cap(0, 25), 0);
        assert_eq!(soft_cap(25, 0), 0);
        assert!(soft_cap(1_000_000, 25).abs() <= 25);
        assert!(soft_cap(-1_000_000, 25).abs() <= 25);
        // Strictly increasing on the positive side, strictly increasing on the
        // negative side: cheap preference differences still discriminate.
        let positives: Vec<i64> = [1, 5, 25, 100, 400]
            .iter()
            .map(|r| soft_cap(*r, 25))
            .collect();
        assert!(positives.windows(2).all(|w| w[1] > w[0]), "{positives:?}");
        let negatives: Vec<i64> = [-1, -5, -25, -100, -400]
            .iter()
            .map(|r| soft_cap(*r, 25))
            .collect();
        assert!(negatives.windows(2).all(|w| w[1] < w[0]), "{negatives:?}");
        // Odd symmetry.
        for raw in [7, 40, 999] {
            assert_eq!(soft_cap(-raw, 25), -soft_cap(raw, 25));
        }
    }

    #[test]
    fn legacy_profile_names_are_normalized() {
        let mut cfg = AutoRouterConfig {
            effort_profile: "balanced".into(),
            ..Default::default()
        };
        assert_eq!(cfg.clone().validated().unwrap().effort_profile, "auto");
        cfg.effort_profile = "reasoning".into();
        assert_eq!(cfg.clone().validated().unwrap().effort_profile, "strong");
        cfg.effort_profiles.high = Some("reasoning".into());
        assert!(cfg.clone().validated().is_ok());
        cfg.effort_profile = "turbo".into();
        assert!(cfg.validated().is_err());
    }

    #[test]
    fn context_limit_caps_eligibility_at_500k() {
        let huge = model(
            2,
            "logfare",
            "huge",
            "HUGE",
            "chat",
            true,
            false,
            1,
            Some(1_000_000),
            false,
            Some(90.0),
        );
        let models = vec![huge];
        let ctx = AutoContext {
            estimated_prompt_tokens: Some(600_000),
            ..Default::default()
        };
        let cfg = AutoRouterConfig::default(); // context_limit_tokens = 500_000
        let ranked = rank_with_config(&models, &ctx, &cfg);
        assert_eq!(ranked.len(), 1);
    }

    #[test]
    fn measured_scores_require_trusted_samples() {
        let a = fast(1, 1);
        let b = fast(2, 2);
        let models = vec![a, b];
        let ctx = AutoContext {
            measured: measured(2, 100.0, 100.0, 1),
            ..Default::default()
        };
        assert_eq!(
            rank_with_config(&models, &ctx, &AutoRouterConfig::default())[0].model_identifier,
            "fast-1"
        );
    }
}
