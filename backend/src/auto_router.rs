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
//!   * Speed vs. quality — Low/Medium prefer "fast" (or lower `sort_order`);
//!     High/Ultra prefer "reasoning"-class models (or higher `context_window`).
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
/// constants below, so databases with no app_config rows behave identically.
///
/// Every field is admin-editable from the Auto tab. The router is deterministic
/// and pure: given the same models + context + config it always picks the same
/// model, so an administrator can reason about (and reproduce) any decision.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AutoRouterConfig {
    /// Global bias: `balanced` | `fast` | `reasoning`.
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
    /// automatic probe results (graded strength, throughput, reliability). The
    /// static rules above still apply; measured scores are an additional layer, so
    /// a model with no probe data yet simply ranks by the rules as before.
    #[serde(default = "default_true")]
    pub use_measured_scores: bool,
    /// Weight (points at score 100) for a model's graded strength.
    #[serde(default = "default_strength_weight")]
    pub strength_weight: i64,
    /// Weight (points at score 100) for a model's measured throughput.
    #[serde(default = "default_speed_weight")]
    pub speed_weight: i64,
    /// Weight (points at score 100) for a model's measured reliability.
    #[serde(default = "default_reliability_weight")]
    pub reliability_weight: i64,
    /// Minimum number of probe samples before a measured score is trusted. A
    /// freshly probed model is not allowed to leapfrog proven ones on one lucky
    /// run.
    #[serde(default = "default_min_samples")]
    pub min_samples_for_measured: i64,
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
    60
}
fn default_speed_weight() -> i64 {
    30
}
fn default_reliability_weight() -> i64 {
    40
}
fn default_min_samples() -> i64 {
    3
}
fn default_true() -> bool {
    true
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
            effort_profile: "balanced".to_string(),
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
            allow_text_fallback_for_images: true,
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
            min_samples_for_measured: default_min_samples(),
        }
    }
}

impl AutoRouterConfig {
    pub fn validated(mut self) -> Result<Self, String> {
        self.effort_profile = match self.effort_profile.trim().to_lowercase().as_str() {
            "balanced" | "fast" | "reasoning" => self.effort_profile.trim().to_lowercase(),
            _ => return Err("effort_profile must be balanced, fast, or reasoning".into()),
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
            ("min_samples_for_measured", self.min_samples_for_measured),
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
        {
            return Err("scales, caps and thresholds must be non-negative".into());
        }
        if !(1..=100).contains(&self.candidate_count) {
            return Err("candidate_count must be between 1 and 100".into());
        }
        if !self.fallback_model.is_empty() && self.fallback_model.split_once('/').is_none() {
            return Err("fallback_model must be 'provider/identifier'".into());
        }
        // Per-effort overrides must be valid profile names when present.
        for (level, profile) in [
            ("low", &self.effort_profiles.low),
            ("medium", &self.effort_profiles.medium),
            ("high", &self.effort_profiles.high),
            ("ultra", &self.effort_profiles.ultra),
        ] {
            if let Some(p) = profile {
                let p = p.trim().to_lowercase();
                if !matches!(p.as_str(), "balanced" | "fast" | "reasoning") {
                    return Err(format!(
                        "effort_profiles.{level} must be balanced, fast, or reasoning"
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

/// A model's automatically measured benchmark score (0..100 per axis).
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct MeasuredScore {
    /// Graded-accuracy score: how often the model answered probes correctly.
    pub strength: f64,
    /// Throughput score: output tokens per second on probe calls.
    pub speed: f64,
    /// Reliability score: how often the model responded without error.
    pub reliability: f64,
    /// Number of probe samples behind these numbers.
    pub samples: i64,
    /// Owner-set capability score (0..100) copied from the provider's ranking.
    /// When present it REPLACES `strength` and is trusted without samples — a
    /// hand-set score is an assertion, not an estimate.
    pub manual_strength: Option<f64>,
}

impl MeasuredScore {
    /// Whether this score has enough samples to be trusted for routing: at
    /// least one sample, and at least `min_samples` when that is positive. A
    /// manually set strength is always trusted.
    pub fn is_trusted(&self, min_samples: i64) -> bool {
        self.manual_strength.is_some() || (self.samples > 0 && self.samples >= min_samples.max(1))
    }

    /// The strength to rank with: the manual score when the owner set one,
    /// otherwise the graded probe score.
    pub fn effective_strength(&self) -> f64 {
        self.manual_strength.unwrap_or(self.strength)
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
            let required = needed + cfg.context_reserve_output;
            let fits: Vec<&Model> = eligible
                .iter()
                .copied()
                .filter(|m| m.context_window.map_or(true, |w| w >= required))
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

    // Sort by deterministic score (higher = preferred) via descending sort_by_key.
    eligible.sort_by_key(|m| std::cmp::Reverse(score_with_config(m, ctx, cfg)));

    // Deterministic tie-breaks for equal scores.
    if cfg.context_tiebreak || cfg.order_tiebreak {
        eligible.sort_by(|a, b| {
            let sa = score_with_config(a, ctx, cfg);
            let sb = score_with_config(b, ctx, cfg);
            sb.cmp(&sa)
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
                .then_with(|| a.id.cmp(&b.id))
        });
    }
    eligible
}

/// The effective profile for this turn: a per-effort override wins over the
/// global `effort_profile`.
fn effective_profile(cfg: &AutoRouterConfig, effort: Option<&str>) -> String {
    let override_profile = match effort {
        Some("low") => cfg.effort_profiles.low.as_deref(),
        Some("medium") => cfg.effort_profiles.medium.as_deref(),
        Some("high") => cfg.effort_profiles.high.as_deref(),
        Some("ultra") => cfg.effort_profiles.ultra.as_deref(),
        _ => None,
    };
    override_profile
        .map(|p| p.trim().to_lowercase())
        .unwrap_or_else(|| cfg.effort_profile.clone())
}

/// A comparable readiness score for one candidate under this context.
fn score_with_config(m: &Model, ctx: &AutoContext, cfg: &AutoRouterConfig) -> i64 {
    let mut s = 0i64;
    // Measured benchmark contributions (additive over the static rules). A model
    // with no trusted probe data contributes nothing, so pre-benchmark behaviour
    // is unchanged.
    if cfg.use_measured_scores {
        if let Some(ms) = ctx.measured.get(&m.id) {
            if ms.is_trusted(cfg.min_samples_for_measured) {
                s += (ms.effective_strength() / 100.0 * cfg.strength_weight as f64) as i64;
                s += (ms.speed / 100.0 * cfg.speed_weight as f64) as i64;
                s += (ms.reliability / 100.0 * cfg.reliability_weight as f64) as i64;
            }
        }
    }
    let effort_high = effort_is_high(ctx.effort.as_deref());
    let profile = effective_profile(cfg, ctx.effort.as_deref());
    let reasoning_profile = profile == "reasoning";
    let fast_profile = profile == "fast";
    // Tooling matters most for high-effort agentic turns.
    if effort_high && !m.supports_tools {
        s -= cfg.tool_missing_penalty;
    }
    // Preference for tools is soft otherwise.
    if m.supports_tools {
        s += cfg.tool_supported_bonus;
    }
    // Speed vs quality by effort.
    if effort_high || reasoning_profile {
        if is_reasoning(m) {
            s += cfg.reasoning_bonus;
        }
        // Prefer larger context for deep planning.
        if let Some(w) = m.context_window {
            s += ((w / 1024).max(0) * cfg.context_window_scale).min(cfg.context_window_cap);
        }
    } else if !reasoning_profile {
        if is_fast(m) {
            s += cfg.fast_bonus;
        }
    }
    if fast_profile && is_fast(m) {
        s += cfg.fast_bonus;
    }
    // Basic-content heuristic (never an LLM call): a long or technical prompt is
    // a soft preference for a reasoning-class / larger-context model, so Auto
    // makes a sensible pick even on the very first turn with no history.
    if ctx.looks_technical || ctx.prompt_chars >= 2_000 {
        if is_reasoning(m) {
            s += cfg.reasoning_bonus;
        }
        if let Some(w) = m.context_window {
            s += ((w / 1024).max(0) * cfg.context_window_scale).min(cfg.context_window_cap);
        }
    }
    if reasoning_profile && is_reasoning(m) {
        s += cfg.reasoning_bonus;
    }
    // Long-context preference (independent of effort).
    if cfg.long_context_bonus != 0 {
        if let Some(w) = m.context_window {
            if w >= cfg.long_context_threshold {
                s += cfg.long_context_bonus;
            }
        }
    }
    // Soft preference for multimodal models even without images this turn.
    if cfg.vision_capable_bonus != 0 && accepts_images(m) {
        s += cfg.vision_capable_bonus;
    }
    // Vision capability bonus when the turn explicitly needs it.
    if ctx.has_images && accepts_images(m) {
        s += cfg.vision_bonus;
    }
    // Default + sort-order tie-breakers.
    if cfg.default_tiebreak && m.is_default {
        s += cfg.default_bonus;
    }
    if cfg.sort_tiebreak {
        s -= m.sort_order.min(cfg.sort_order_cap).max(0) * cfg.sort_order_scale;
    } else if cfg.soft_sort_penalty != 0 {
        s -= m.sort_order.max(0) * cfg.soft_sort_penalty;
    }
    s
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
            manual_strength: None,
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
        )
    }

    #[test]
    fn low_effort_prefers_fast() {
        let models = vec![reasoning(1, 1), fast(2, 2)];
        let ctx = AutoContext {
            has_images: false,
            effort: Some("low".into()),
            ..Default::default()
        };
        assert_eq!(rank(&models, &ctx)[0].model_identifier, "fast-2");
        // The reasoning model is still a valid fallback.
        assert_eq!(rank(&models, &ctx)[1].model_identifier, "deep-1");
    }

    #[test]
    fn high_effort_prefers_reasoning() {
        let models = vec![fast(1, 1), reasoning(2, 2)];
        let ctx = AutoContext {
            has_images: false,
            effort: Some("ultra".into()),
            ..Default::default()
        };
        assert_eq!(rank(&models, &ctx)[0].model_identifier, "deep-2");
    }

    #[test]
    fn medium_uses_sort_order_default_tiebreak() {
        let a = model(1, "logfare", "a", "A", "chat", true, true, 5, None, false);
        let b = model(2, "logfare", "b", "B", "chat", true, false, 1, None, false);
        let ctx = AutoContext {
            has_images: false,
            effort: Some("medium".into()),
            ..Default::default()
        };
        // Default wins over sort_order here ("a" is default).
        assert_eq!(rank(&[a.clone(), b.clone()], &ctx)[0].model_identifier, "a");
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
        // A vision turn REQUIRES an image-capable model: the text-only one is
        // excluded from eligibility (capability enforcement, not soft preference).
        assert_eq!(ranked[0].model_identifier, "see-2");
        assert_eq!(ranked.len(), 1);
    }

    #[test]
    fn best_skips_unavailable_providers() {
        // fast lives on "logfare" (unavailable); reasoning lives on "freeinference".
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
        let ctx = AutoContext::default();
        assert!(best(&models, &ctx, &|_| false).is_none());
    }

    #[test]
    fn candidate_refs_are_internal_and_ordered() {
        let models = vec![fast(1, 2), reasoning(2, 1)];
        let ctx = AutoContext {
            has_images: false,
            effort: Some("ultra".into()),
            ..Default::default()
        };
        let refs = candidate_refs(&models, &ctx, 2);
        assert_eq!(refs.first(), Some(&"logfare/deep-2".to_string()));
        assert!(!refs[0].starts_with("display"));
    }

    #[test]
    fn runtime_config_changes_ranking() {
        let models = vec![reasoning(1, 1), fast(2, 2)];
        let ctx = AutoContext {
            has_images: false,
            effort: Some("medium".into()),
            ..Default::default()
        };
        let mut cfg = AutoRouterConfig::default();
        cfg.fast_bonus = 1000;
        cfg.reasoning_bonus = 0;
        assert_eq!(
            rank_with_config(&models, &ctx, &cfg)[0].model_identifier,
            "fast-2"
        );

        cfg.default_tiebreak = false;
        cfg.sort_tiebreak = false;
        assert_eq!(cfg.validated().unwrap().effort_profile, "balanced");
    }

    #[test]
    fn per_effort_profile_overrides_the_global_profile() {
        let models = vec![reasoning(1, 1), fast(2, 2)];
        let mut cfg = AutoRouterConfig::default();
        // Global profile prefers speed, but Ultra is overridden to reasoning.
        cfg.effort_profile = "fast".into();
        cfg.effort_profiles.ultra = Some("reasoning".into());
        let ultra = AutoContext {
            has_images: false,
            effort: Some("ultra".into()),
            ..Default::default()
        };
        assert_eq!(
            rank_with_config(&models, &ultra, &cfg)[0].model_identifier,
            "deep-1"
        );
        // Low still uses the global fast profile.
        let low = AutoContext {
            has_images: false,
            effort: Some("low".into()),
            ..Default::default()
        };
        assert_eq!(
            rank_with_config(&models, &low, &cfg)[0].model_identifier,
            "fast-2"
        );
    }

    #[test]
    fn invalid_per_effort_profile_is_rejected() {
        let mut cfg = AutoRouterConfig::default();
        cfg.effort_profiles.high = Some("turbo".into());
        assert!(cfg.validated().is_err());
    }

    #[test]
    fn long_context_bonus_prefers_larger_windows() {
        let small = model(
            1,
            "logfare",
            "small",
            "Small",
            "chat",
            true,
            false,
            1,
            Some(8192),
            false,
        );
        let large = model(
            2,
            "logfare",
            "large",
            "Large",
            "chat",
            true,
            false,
            2,
            Some(131072),
            false,
        );
        let models = vec![small, large];
        let ctx = AutoContext {
            has_images: false,
            effort: Some("medium".into()),
            ..Default::default()
        };
        let mut cfg = AutoRouterConfig::default();
        cfg.long_context_bonus = 500;
        cfg.long_context_threshold = 32768;
        assert_eq!(
            rank_with_config(&models, &ctx, &cfg)[0].model_identifier,
            "large"
        );
    }

    #[test]
    fn max_candidates_caps_the_considered_set() {
        let models = vec![fast(1, 1), fast(2, 2), fast(3, 3)];
        let ctx = AutoContext::default();
        let mut cfg = AutoRouterConfig::default();
        cfg.max_candidates = 1;
        assert_eq!(rank_with_config(&models, &ctx, &cfg).len(), 1);
    }

    #[test]
    fn image_turn_can_refuse_text_fallback() {
        let models = vec![fast(1, 1)];
        let ctx = AutoContext {
            has_images: true,
            effort: Some("medium".into()),
            ..Default::default()
        };
        let mut cfg = AutoRouterConfig::default();
        cfg.allow_text_fallback_for_images = false;
        assert!(rank_with_config(&models, &ctx, &cfg).is_empty());
        // With the default (allow fallback) the text model is still usable.
        assert_eq!(
            rank_with_config(&models, &ctx, &AutoRouterConfig::default()).len(),
            1
        );
    }

    #[test]
    fn vision_capable_bonus_prefers_multimodal_without_images() {
        let text = fast(1, 1);
        let see = vision(2, 2);
        let models = vec![text, see];
        let ctx = AutoContext {
            has_images: false,
            effort: Some("medium".into()),
            ..Default::default()
        };
        let mut cfg = AutoRouterConfig::default();
        cfg.vision_capable_bonus = 500;
        assert_eq!(
            rank_with_config(&models, &ctx, &cfg)[0].model_identifier,
            "see-2"
        );
    }

    #[test]
    fn tie_breaks_are_deterministic_by_context_then_order() {
        // Identical scores: the larger context window wins, then lower sort_order.
        let a = model(
            1,
            "logfare",
            "a",
            "A",
            "chat",
            true,
            false,
            5,
            Some(8192),
            false,
        );
        let b = model(
            2,
            "logfare",
            "b",
            "B",
            "chat",
            true,
            false,
            1,
            Some(65536),
            false,
        );
        let models = vec![a, b];
        let ctx = AutoContext {
            has_images: false,
            effort: Some("medium".into()),
            ..Default::default()
        };
        let mut cfg = AutoRouterConfig::default();
        cfg.default_tiebreak = false;
        cfg.sort_tiebreak = false;
        assert_eq!(
            rank_with_config(&models, &ctx, &cfg)[0].model_identifier,
            "b"
        );
    }

    #[test]
    fn context_limit_excludes_models_that_cannot_fit_the_turn() {
        // A small-window model and a large-window model. The prompt estimate plus
        // the output reserve only fits the large one.
        let small = model(
            1,
            "logfare",
            "small",
            "Small",
            "chat",
            true,
            false,
            1,
            Some(8192),
            false,
        );
        let large = model(
            2,
            "logfare",
            "large",
            "Large",
            "chat",
            true,
            false,
            2,
            Some(131072),
            false,
        );
        let models = vec![small, large];
        let ctx = AutoContext {
            has_images: false,
            effort: Some("medium".into()),
            estimated_prompt_tokens: Some(10_000), // + 4096 reserve > 8192
            ..Default::default()
        };
        let cfg = AutoRouterConfig::default(); // enforce_context_limits = true
        let ranked = rank_with_config(&models, &ctx, &cfg);
        assert_eq!(ranked.len(), 1, "the too-small model must be excluded");
        assert_eq!(ranked[0].model_identifier, "large");
    }

    #[test]
    fn context_limit_degrades_to_largest_window_when_nothing_fits() {
        // Both models are too small for the estimate: the turn still runs on the
        // largest-window model rather than erroring.
        let small = model(
            1,
            "logfare",
            "small",
            "Small",
            "chat",
            true,
            false,
            1,
            Some(4096),
            false,
        );
        let tiny = model(
            2,
            "logfare",
            "tiny",
            "Tiny",
            "chat",
            true,
            false,
            2,
            Some(2048),
            false,
        );
        let models = vec![tiny, small];
        let ctx = AutoContext {
            has_images: false,
            effort: Some("medium".into()),
            estimated_prompt_tokens: Some(1_000_000),
            ..Default::default()
        };
        let cfg = AutoRouterConfig::default();
        let ranked = rank_with_config(&models, &ctx, &cfg);
        assert_eq!(ranked.len(), 1);
        assert_eq!(ranked[0].model_identifier, "small");
    }

    #[test]
    fn unknown_context_window_is_never_excluded() {
        // A model with an unknown window (None) cannot be judged — it stays
        // eligible even with a large prompt estimate.
        let unknown = model(
            1, "logfare", "unknown", "Unknown", "chat", true, false, 1, None, false,
        );
        let models = vec![unknown];
        let ctx = AutoContext {
            has_images: false,
            effort: Some("medium".into()),
            estimated_prompt_tokens: Some(1_000_000),
            ..Default::default()
        };
        let cfg = AutoRouterConfig::default();
        assert_eq!(rank_with_config(&models, &ctx, &cfg).len(), 1);
    }

    #[test]
    fn context_limits_can_be_disabled() {
        let small = model(
            1,
            "logfare",
            "small",
            "Small",
            "chat",
            true,
            false,
            1,
            Some(8192),
            false,
        );
        let models = vec![small];
        let ctx = AutoContext {
            has_images: false,
            effort: Some("medium".into()),
            estimated_prompt_tokens: Some(1_000_000),
            ..Default::default()
        };
        let mut cfg = AutoRouterConfig::default();
        cfg.enforce_context_limits = false;
        assert_eq!(rank_with_config(&models, &ctx, &cfg).len(), 1);
    }

    #[test]
    fn measured_scores_promote_the_proven_fast_reliable_model() {
        // Two otherwise-identical models; only their benchmark scores differ.
        let a = fast(1, 1);
        let b = fast(2, 2);
        let models = vec![a, b];
        let mut measured = std::collections::HashMap::new();
        measured.insert(
            1,
            MeasuredScore {
                strength: 50.0,
                speed: 20.0,
                reliability: 60.0,
                samples: 10,
                manual_strength: None,
            },
        );
        measured.insert(
            2,
            MeasuredScore {
                strength: 95.0,
                speed: 90.0,
                reliability: 99.0,
                samples: 10,
                manual_strength: None,
            },
        );
        let ctx = AutoContext {
            has_images: false,
            effort: Some("medium".into()),
            measured,
            ..Default::default()
        };
        assert_eq!(
            rank_with_config(&models, &ctx, &AutoRouterConfig::default())[0].model_identifier,
            "fast-2"
        );
    }

    #[test]
    fn untrusted_scores_are_ignored_until_enough_samples() {
        let a = fast(1, 1);
        let b = fast(2, 2);
        let models = vec![a, b];
        let mut measured = std::collections::HashMap::new();
        // Only ONE sample: below min_samples_for_measured (default 3), so ignored.
        measured.insert(
            2,
            MeasuredScore {
                strength: 100.0,
                speed: 100.0,
                reliability: 100.0,
                samples: 1,
                manual_strength: None,
            },
        );
        let ctx = AutoContext {
            measured,
            ..Default::default()
        };
        // With the measured layer ignored, sort_order (lower wins) picks fast-1.
        assert_eq!(
            rank_with_config(&models, &ctx, &AutoRouterConfig::default())[0].model_identifier,
            "fast-1"
        );
    }

    #[test]
    fn manual_strength_is_trusted_without_samples() {
        // The owner pastes a strength score from the provider ranking; it must
        // rank immediately, before any probe has run (samples: 0).
        let a = fast(1, 1);
        let b = fast(2, 2);
        let models = vec![a, b];
        let mut measured = std::collections::HashMap::new();
        measured.insert(
            2,
            MeasuredScore {
                strength: 0.0,
                speed: 0.0,
                reliability: 0.0,
                samples: 0,
                manual_strength: Some(95.0),
            },
        );
        let ctx = AutoContext {
            measured,
            ..Default::default()
        };
        assert_eq!(
            rank_with_config(&models, &ctx, &AutoRouterConfig::default())[0].model_identifier,
            "fast-2"
        );
    }

    #[test]
    fn manual_strength_overrides_graded_strength() {
        let a = fast(1, 1);
        let b = fast(2, 2);
        let models = vec![a, b];
        let mut measured = std::collections::HashMap::new();
        // Probes graded model 2 poorly, but the owner knows it is the stronger
        // model and set a manual score. The manual score wins.
        measured.insert(
            2,
            MeasuredScore {
                strength: 10.0,
                speed: 20.0,
                reliability: 30.0,
                samples: 10,
                manual_strength: Some(100.0),
            },
        );
        measured.insert(
            1,
            MeasuredScore {
                strength: 40.0,
                speed: 20.0,
                reliability: 30.0,
                samples: 10,
                manual_strength: None,
            },
        );
        let ctx = AutoContext {
            measured,
            ..Default::default()
        };
        let ms = ctx.measured.get(&2).copied().expect("score");
        assert_eq!(ms.effective_strength(), 100.0);
        assert_eq!(
            rank_with_config(&models, &ctx, &AutoRouterConfig::default())[0].model_identifier,
            "fast-2"
        );
    }

    #[test]
    fn measured_scores_can_be_disabled() {
        let a = fast(1, 1);
        let b = fast(2, 2);
        let models = vec![a, b];
        let mut measured = std::collections::HashMap::new();
        measured.insert(
            2,
            MeasuredScore {
                strength: 100.0,
                speed: 100.0,
                reliability: 100.0,
                samples: 50,
                manual_strength: None,
            },
        );
        let ctx = AutoContext {
            measured,
            ..Default::default()
        };
        let mut cfg = AutoRouterConfig::default();
        cfg.use_measured_scores = false;
        assert_eq!(
            rank_with_config(&models, &ctx, &cfg)[0].model_identifier,
            "fast-1"
        );
    }
}
