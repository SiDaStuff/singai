//! Automatic model benchmarking.
//!
//! Auto mode used to rank models entirely from static catalog metadata (tags,
//! context window, sort order). This module measures what each model ACTUALLY
//! does on this deployment by sending one short, fixed, never-changing probe
//! prompt on a timer and measuring the reply — no judge LLM, no manual ranking,
//! no conversation content stored.
//!
//! Two scores are derived and rolled up into `model_scores`:
//!   * speed       — normalized output tokens/second;
//!   * reliability — how often the model COMPLETED the probe within the retry
//!     budget without an error.
//!
//! There is NO graded "strength" from probes: a model's strength ("how good it
//! is") is set MANUALLY by the admin on the catalog row (`models.manual_strength`).
//! This module measures only what a probe can truthfully tell you — speed and
//! whether the model completes — while strength stays an admin assertion.
//!
//! `auto_router` reads these scores per turn and adds them as weights on top of
//! its static rules, scaled by the active auto variant (auto/strong/fast).

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures::StreamExt;
use sqlx::Row;
use sqlx::SqlitePool;

use crate::auto_router::MeasuredScore;
use crate::errors::ApiError;
use crate::models::Model;
use crate::providers::traits::{ChatMessage, ChatRequest, ChatRole, ProviderBox, ProviderRegistry};

/// Interval between automatic probe ticks. Each tick sends the single probe
/// prompt to each enabled chat model.
pub const DEFAULT_PROBE_INTERVAL: Duration = Duration::from_secs(10 * 60);
/// Maximum output tokens requested on a probe (keeps credit cost tiny).
const PROBE_MAX_OUTPUT_TOKENS: u64 = 96;
/// Per-probe upstream timeout (a hung model is a reliability failure, not a hang).
const PROBE_TIMEOUT: Duration = Duration::from_secs(25);
/// How long raw samples are kept (the scores table is the compact summary).
const RESULT_RETENTION_SECS: i64 = 30 * 24 * 3600;
/// How many attempts a model gets to COMPLETE one probe before it is counted as a
/// reliability failure.
pub const PROBE_RETRIES: u32 = 5;

/// Number of recent samples used when computing a score.
const SCORE_WINDOW: i64 = 40;
/// Exponential-decay half-life for samples in the score window (seconds).
const SCORE_HALF_LIFE_SECS: f64 = 7.0 * 24.0 * 3600.0;
/// Tokens/second treated as the top of the speed range. Faster still scores 100.
const SPEED_SATURATION_TPS: f64 = 120.0;

/// The single, fixed, never-changing probe prompt. Every enabled chat model is
/// probed on a timer with THIS exact prompt, so speed and completion are measured
/// against the same workload over time.
#[derive(Debug, Clone, Copy)]
pub struct Probe {
    pub id: &'static str,
    pub system: &'static str,
    pub prompt: &'static str,
}

/// The probe set: exactly one fixed prompt. No grading — the answer's correctness
/// is irrelevant; we only measure speed and whether the model completed within
/// the retry budget.
pub const PROBES: &[Probe] = &[Probe {
    id: "single_probe",
    system: "You are being benchmarked. Reply with a brief, complete answer to the prompt.",
    prompt: "What is the capital of France? Answer in a single short sentence.",
}];

/// Grade a probe response. Deprecated — probes no longer grade correctness.
/// Retained as a no-op returning true so callers that still reference it compile;
/// strength is manual-only now.
pub fn grade(_probe_id: &str, _output: &str) -> bool {
    true
}

/// One persisted probe outcome (raw sample).
#[derive(Debug, Clone, serde::Serialize)]
pub struct ProbeResultEntry {
    pub id: i64,
    pub model_id: i64,
    pub probe_id: String,
    pub responded: bool,
    pub passed: bool,
    pub latency_ms: Option<i64>,
    pub output_tokens: Option<i64>,
    pub tokens_per_sec: Option<f64>,
    pub error_class: Option<String>,
    pub created_at: i64,
}

/// A model's persisted benchmark score, as shown to admins. Strength is NOT here —
/// it is set manually on the model catalog row and shown/probed separately.
#[derive(Debug, Clone, serde::Serialize)]
pub struct ModelScoreEntry {
    pub model_id: i64,
    pub speed: f64,
    pub reliability: f64,
    pub samples: i64,
    pub avg_latency_ms: Option<f64>,
    pub avg_tokens_per_sec: Option<f64>,
    pub updated_at: i64,
}

/// Summary of a full benchmark sweep.
#[derive(Debug, Clone, serde::Serialize)]
pub struct ProbeRunSummary {
    pub models: usize,
    pub probes: usize,
    pub responded: usize,
    pub passed: usize,
    pub failures: usize,
}

/// Load the measured scores for every model into the router's lookup map. Called
/// once per Auto turn; missing tables (before migration) yield an empty map.
/// Probes measure only speed + reliability; strength is read directly from the
/// model's `manual_strength` field by the router.
pub async fn load_measured_scores(db: &SqlitePool) -> HashMap<i64, MeasuredScore> {
    type RowData = (i64, f64, f64, i64);
    let rows = sqlx::query_as::<_, RowData>(
        "SELECT model_id, speed, reliability, samples FROM model_scores",
    )
    .fetch_all(db)
    .await;
    let mut out = HashMap::new();
    if let Ok(rows) = rows {
        for (id, speed, reliability, samples) in rows {
            out.insert(
                id,
                MeasuredScore {
                    speed,
                    reliability,
                    samples,
                },
            );
        }
    }
    out
}

/// List all rolled-up model scores (admin view).
pub async fn list_scores(db: &SqlitePool) -> Result<Vec<ModelScoreEntry>, ApiError> {
    type RowData = (i64, f64, f64, i64, Option<f64>, Option<f64>, i64);
    let rows = sqlx::query_as::<_, RowData>(
        "SELECT model_id, speed, reliability, samples,
                avg_latency_ms, avg_tokens_per_sec, updated_at
         FROM model_scores ORDER BY reliability DESC, model_id",
    )
    .fetch_all(db)
    .await
    .map_err(|_| ApiError::internal())?;
    Ok(rows
        .into_iter()
        .map(
            |(
                model_id,
                speed,
                reliability,
                samples,
                avg_latency_ms,
                avg_tokens_per_sec,
                updated_at,
            )| ModelScoreEntry {
                model_id,
                speed,
                reliability,
                samples,
                avg_latency_ms,
                avg_tokens_per_sec,
                updated_at,
            },
        )
        .collect())
}

/// Recent raw probe samples for one model (admin view), newest first.
pub async fn list_results(
    db: &SqlitePool,
    model_id: Option<i64>,
    limit: i64,
) -> Result<Vec<ProbeResultEntry>, ApiError> {
    let limit = limit.clamp(1, 200);
    let rows = sqlx::query(
        "SELECT id, model_id, probe_id, responded, passed, latency_ms, output_tokens,
                tokens_per_sec, error_class, created_at
         FROM model_probe_results
         WHERE (?1 IS NULL OR model_id = ?1)
         ORDER BY created_at DESC, id DESC LIMIT ?2",
    )
    .bind(model_id)
    .bind(limit)
    .fetch_all(db)
    .await
    .map_err(|_| ApiError::internal())?;
    Ok(rows
        .into_iter()
        .map(|r| ProbeResultEntry {
            id: r.get("id"),
            model_id: r.get("model_id"),
            probe_id: r.get("probe_id"),
            responded: r.get::<i64, _>("responded") != 0,
            passed: r.get::<i64, _>("passed") != 0,
            latency_ms: r.get("latency_ms"),
            output_tokens: r.get("output_tokens"),
            tokens_per_sec: r.get("tokens_per_sec"),
            error_class: r.get("error_class"),
            created_at: r.get("created_at"),
        })
        .collect())
}

/// Classify a provider error so reliability failures are legible in the UI.
pub fn error_class(err: &str) -> &'static str {
    let lower = err.to_ascii_lowercase();
    if lower.contains("timeout") || lower.contains("timed out") {
        "timeout"
    } else if lower.contains("401") || lower.contains("403") || lower.contains("unauthorized") {
        "auth"
    } else if lower.contains("429") || lower.contains("rate limit") || lower.contains("quota") {
        "rate_limit"
    } else if lower.contains("5") && lower.contains("http") {
        "http"
    } else {
        "other"
    }
}

/// Run one probe against one provider/model with up to [`PROBE_RETRIES`] attempts
/// to COMPLETE (respond with non-empty content, no error). The precise once-delivered
/// answer is irrelevant — we only measure whether the model can complete a simple
/// prompt within the retry budget (reliability) and how fast it does so (speed).
/// Returns `(responded, completed, latency_ms, output_tokens, tokens_per_sec, error_class)`.
async fn run_probe(
    provider: &ProviderBox,
    model_ref: &str,
    probe: &Probe,
) -> (
    bool,
    bool,
    Option<i64>,
    Option<i64>,
    Option<f64>,
    Option<String>,
) {
    // Short-lived streaming-free completion used for a speed + completion probe.
    let make_req = || ChatRequest {
        public_progress: false,
        model: model_ref.to_string(),
        messages: vec![
            ChatMessage::new(ChatRole::System, probe.system),
            ChatMessage::new(ChatRole::User, probe.prompt),
        ],
        max_output_tokens: Some(PROBE_MAX_OUTPUT_TOKENS),
        think_more: false,
        reasoning_effort: None,
        tools: None, // probes never invoke tools (and never pay for tool schemas)
    };

    // Final measured result from a successful completion, or the last failure.
    let mut final_result: (
        bool,
        bool,
        Option<i64>,
        Option<i64>,
        Option<f64>,
        Option<String>,
    ) = (false, false, None, None, None, None);

    for attempt in 0..PROBE_RETRIES {
        let started = Instant::now();
        let outcome = tokio::time::timeout(PROBE_TIMEOUT, provider.complete(make_req())).await;
        let latency_ms = started.elapsed().as_millis() as i64;

        let result: (
            bool,
            bool,
            Option<i64>,
            Option<i64>,
            Option<f64>,
            Option<String>,
        ) = match outcome {
            Ok(Ok(completion)) => {
                let output_tokens = completion.output_tokens.map(|n| n as i64).or_else(|| {
                    // Providers that don't report usage: estimate from characters so
                    // the speed score still has a signal (4 chars ≈ 1 token).
                    let est = (completion.content.chars().count() / 4) as i64;
                    (est > 0).then_some(est)
                });
                let tps = output_tokens.map(|n| n as f64 / (latency_ms.max(1) as f64 / 1000.0));
                let responded = !completion.content.trim().is_empty();
                // "ever_delivered" from a real completion is a success; correctness
                // is not measured (strength is manual-only).
                let completed = responded;
                let err = if responded {
                    None
                } else {
                    Some("empty".to_string())
                };
                (
                    responded,
                    completed,
                    Some(latency_ms),
                    output_tokens,
                    tps,
                    err,
                )
            }
            Ok(Err(e)) => (
                false,
                false,
                Some(latency_ms),
                None,
                None,
                Some(error_class(&e.to_string()).to_string()),
            ),
            Err(_) => (
                false,
                false,
                Some(latency_ms),
                None,
                None,
                Some("timeout".to_string()),
            ),
        };

        // A successful completion ends the retry loop; keep the measured speed.
        if result.0 {
            return result;
        }
        final_result = result;
        if attempt + 1 < PROBE_RETRIES {
            // Small backoff between retries so a transient outage has a chance to
            // clear before burning the rest of the budget.
            tokio::time::sleep(Duration::from_millis(250 * (attempt as u64 + 1))).await;
        }
    }
    final_result
}

/// Recompute one model's rolled-up scores from its recent samples.
///
/// Probes measure ONLY reliability (fraction of samples that completed/responded)
/// and speed (throughput). Strength is NOT derived here — it is set manually by
/// the admin on the catalog row (`models.manual_strength`) and the router reads
/// it directly. The `model_scores.strength` column is still written as 0.0 for
/// schema continuity but is never consumed by routing.
///
/// Each axis is an exponentially time-weighted average over the last
/// `SCORE_WINDOW` samples. Weight is `2^(-age / half_life)`, so a model that got
/// worse recently falls faster than a one-off failure would suggest, while old
/// results still contribute. Everything is scaled to 0..100.
async fn rollup_scores(db: &SqlitePool, model_id: i64, now: i64) -> Result<(), ApiError> {
    // ---- all-sample window (reliability + speed) ----
    // `latency_ms` is stored INTEGER; decode it as i64 (a mismatched f64 decode
    // used to make this whole rollup return an error, leaving model_scores empty
    // even after probes run — the "no stats" symptom).
    type Sample = (i64, i64, Option<f64>, Option<i64>);
    let rows = sqlx::query_as::<_, Sample>(
        "SELECT responded, created_at, tokens_per_sec, latency_ms
         FROM (SELECT responded, created_at, tokens_per_sec, latency_ms
               FROM model_probe_results WHERE model_id = ?1
               ORDER BY created_at DESC, id DESC LIMIT ?2)
         ORDER BY created_at ASC",
    )
    .bind(model_id)
    .bind(SCORE_WINDOW)
    .fetch_all(db)
    .await
    .map_err(|_| ApiError::internal())?;
    if rows.is_empty() {
        return Ok(());
    }

    let mut weight_sum = 0.0;
    let mut responded_sum = 0.0;
    let mut speed_sum = 0.0;
    let mut speed_weight_sum = 0.0;
    let mut lat_sum = 0.0;
    let mut lat_weight_sum = 0.0;

    for (responded, created_at, tps, latency) in &rows {
        let age = (now - created_at).max(0) as f64;
        let w = 2.0_f64.powf(-age / SCORE_HALF_LIFE_SECS);
        weight_sum += w;
        responded_sum += w * (*responded as f64);
        if let Some(t) = tps {
            speed_sum += w * (*t).min(SPEED_SATURATION_TPS);
            speed_weight_sum += w;
        }
        // Latency is reported to admins but doesn't drive ranking directly: speed
        // (tokens/sec) does, so a verbose model isn't rewarded for being slow.
        if let Some(ms) = latency {
            lat_sum += w * *ms as f64;
            lat_weight_sum += w;
        }
    }

    let reliability = if weight_sum > 0.0 {
        (responded_sum / weight_sum * 100.0).min(100.0)
    } else {
        0.0
    };
    let speed = if speed_weight_sum > 0.0 {
        (speed_sum / speed_weight_sum / SPEED_SATURATION_TPS * 100.0).min(100.0)
    } else {
        0.0
    };
    let avg_latency = if lat_weight_sum > 0.0 {
        Some(lat_sum / lat_weight_sum)
    } else {
        None
    };
    let avg_tps = if speed_weight_sum > 0.0 {
        Some(speed_sum / speed_weight_sum)
    } else {
        None
    };
    let samples = rows.len() as i64;

    sqlx::query(
        "INSERT INTO model_scores
            (model_id, strength, speed, reliability, samples, avg_latency_ms, avg_tokens_per_sec, updated_at)
         VALUES (?1, 0, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(model_id) DO UPDATE SET
            speed = excluded.speed,
            reliability = excluded.reliability, samples = excluded.samples,
            avg_latency_ms = excluded.avg_latency_ms,
            avg_tokens_per_sec = excluded.avg_tokens_per_sec,
            updated_at = excluded.updated_at",
    )
    .bind(model_id)
    .bind(speed)
    .bind(reliability)
    .bind(samples)
    .bind(avg_latency)
    .bind(avg_tps)
    .bind(now)
    .execute(db)
    .await
    .map_err(|_| ApiError::internal())?;
    Ok(())
}

/// Run a full benchmark sweep across every enabled model and persist results.
/// Safe to call manually (admin action). One model failing never aborts the
/// sweep. The background scheduler does NOT use this — it sends one probe per
/// model per tick via [`run_probe_tick`] — but the admin "run benchmark now"
/// action still wants a complete picture in one shot.
pub async fn run_probe_sweep(
    db: &SqlitePool,
    providers: &ProviderRegistry,
) -> Result<ProbeRunSummary, ApiError> {
    Ok(probe_models(db, providers, PROBES, None).await)
}

/// Same as [`run_probe_sweep`] but with a live per-probe callback, so a streaming
/// admin view can report progress as each (model, probe) finishes. The callback
/// receives `(model_ref, probe_id, responded, passed)`.
pub async fn run_probe_sweep_cb(
    db: &SqlitePool,
    providers: &ProviderRegistry,
    on_result: impl Fn(&str, &str, bool, bool) + Send + Sync,
) -> Result<ProbeRunSummary, ApiError> {
    Ok(probe_models(db, providers, PROBES, Some(&on_result)).await)
}

/// The chat-capable, configured models a full sweep will probe (in probe order),
/// so a streaming admin view can name them up front. Mirrors the filter used by
/// [`probe_models`]; a model with no configured provider is skipped (it isn't a
/// failure — just not measurable).
pub async fn probe_target_models(db: &SqlitePool, providers: &ProviderRegistry) -> Vec<Model> {
    let Ok(models) = crate::models::enabled_models(db).await else {
        return Vec::new();
    };
    models
        .into_iter()
        .filter(|m| m.supports_operation("chat"))
        .filter(|m| {
            providers
                .get(&m.provider)
                .map(|p| {
                    p.availability().status == crate::providers::traits::ProviderStatus::Configured
                })
                .unwrap_or(false)
        })
        .collect()
}

/// Run a single probe against every enabled chat model. This is what the
/// scheduler calls once per interval, rotating `probe` through [`PROBES`] so a
/// model is sampled continuously instead of in a six-call burst.
pub async fn run_probe_tick(
    db: &SqlitePool,
    providers: &ProviderRegistry,
    probe: &Probe,
) -> Result<ProbeRunSummary, ApiError> {
    Ok(probe_models(db, providers, std::slice::from_ref(probe), None).await)
}

/// A per-probe live callback for a streaming admin view:
/// `fn(model_ref, probe_id, responded, passed)`.
type ProbeResultCallback<'a> = dyn Fn(&str, &str, bool, bool) + Send + Sync + 'a;

/// Send each probe in `probes` to every enabled chat model and persist the
/// graded outcomes, then prune expired raw samples. Runs the (model, probe)
/// calls with a bounded concurrency so a multi-model sweep finishes in roughly
/// the max per-probe latency instead of models×probes stacked serially.
///
/// `on_result` is invoked (fire-and-forget, awaited) after each individual
/// probe result is persisted, so a streaming admin view can report live which
/// model+probe just finished and what it scored. A non-closure `None` runs the
/// plain (non-streaming) sweep.
async fn probe_models<'a>(
    db: &SqlitePool,
    providers: &ProviderRegistry,
    probes: &[Probe],
    on_result: Option<&ProbeResultCallback<'a>>,
) -> ProbeRunSummary {
    // Probe only models that can actually serve a chat turn. Image-generation /
    // edit / variation models are catalog rows but cannot answer a chat
    // completion, so probing them would record a guaranteed failure (a bogus
    // reliability score) and burn credits for nothing.
    let models: Vec<Model> = match crate::models::enabled_models(db).await {
        Ok(models) => models
            .into_iter()
            .filter(|m| m.supports_operation("chat"))
            .collect(),
        Err(_) => {
            return ProbeRunSummary {
                models: 0,
                probes: 0,
                responded: 0,
                passed: 0,
                failures: 0,
            }
        }
    };
    let now = crate::auth::now_unix();
    let mut summary = ProbeRunSummary {
        models: 0,
        probes: 0,
        responded: 0,
        passed: 0,
        failures: 0,
    };

    // Resolve each chat-capable model to its provider once (before the loop).
    // Concurrency is bounded by a semaphore so we never fire an unbounded blast
    // of upstream requests; each probe still has its own 25s timeout, but up to
    // CONCURRENCY run in parallel, so a sweep is bounded by latency not count.
    const CONCURRENCY: usize = 3;
    let sem = Arc::new(tokio::sync::Semaphore::new(CONCURRENCY));

    // Build the ordered list of (model, provider, model_ref) that will be probed.
    struct ProbeTarget {
        model: Model,
        provider: ProviderBox,
        model_ref: String,
    }
    let targets: Vec<ProbeTarget> = models
        .into_iter()
        .filter_map(|model| {
            let provider = providers.get(&model.provider).cloned().or_else(|| {
                providers
                    .values()
                    .find(|p| p.name() == model.provider)
                    .cloned()
            })?;
            if provider.availability().status
                != crate::providers::traits::ProviderStatus::Configured
            {
                return None;
            }
            Some(ProbeTarget {
                model_ref: format!("{}/{}", model.provider, model.model_identifier),
                provider,
                model,
            })
        })
        .collect();
    summary.models = targets.len();
    if targets.is_empty() {
        return summary;
    }

    // Expand into one work item per (target, probe) and keep its exact probe id
    // alongside the result so persistence never mis-labels a probe.
    struct WorkResult {
        target_index: usize,
        probe_id: &'static str,
        responded: bool,
        passed: bool,
        latency_ms: Option<i64>,
        output_tokens: Option<i64>,
        tokens_per_sec: Option<f64>,
        error_class: Option<String>,
    }
    let mut in_flight = futures::stream::FuturesUnordered::new();
    let mut results: Vec<WorkResult> = Vec::with_capacity(targets.len() * probes.len());

    for (ti, target) in targets.iter().enumerate() {
        for probe in probes.iter().copied() {
            let provider = target.provider.clone();
            let model_ref = target.model_ref.clone();
            let permit = Arc::clone(&sem);
            in_flight.push(async move {
                // Wait for a concurrency slot (released when the request resolves).
                let _guard = permit.acquire_owned().await.ok();
                let (responded, passed, latency_ms, output_tokens, tps, error_class) =
                    run_probe(&provider, &model_ref, &probe).await;
                (
                    ti,
                    probe.id,
                    responded,
                    passed,
                    latency_ms,
                    output_tokens,
                    tps,
                    error_class,
                )
            });
        }
    }

    // Per-model rollup keys are collected after incoming results are drained.
    let mut model_responded: Vec<usize> = vec![0; targets.len()];
    let mut model_passed: Vec<usize> = vec![0; targets.len()];
    while let Some((ti, probe_id, responded, passed, latency_ms, output_tokens, tps, error_class)) =
        in_flight.next().await
    {
        results.push(WorkResult {
            target_index: ti,
            probe_id,
            responded,
            passed,
            latency_ms,
            output_tokens,
            tokens_per_sec: tps,
            error_class,
        });
        summary.probes += 1;
        if responded {
            summary.responded += 1;
            model_responded[ti] += 1;
        } else {
            summary.failures += 1;
        }
        if passed {
            summary.passed += 1;
            model_passed[ti] += 1;
        }
        // Fire the live callback for a streaming admin view (fields already
        // persisted below in the model loop).
        if let Some(cb) = on_result {
            cb(&targets[ti].model_ref, probe_id, responded, passed);
        }
    }
    let _ = model_responded;
    let _ = model_passed;

    // Persist each result, grouped by model for its rollup.
    for (ti, target) in targets.iter().enumerate() {
        for r in results.iter().filter(|r| r.target_index == ti) {
            record_sample(
                db,
                target.model.id,
                &target.model.provider,
                &target.model.model_identifier,
                r.probe_id,
                r.responded,
                r.passed,
                r.latency_ms,
                r.output_tokens,
                r.tokens_per_sec,
                r.error_class.as_deref(),
                now,
            )
            .await;
        }
        let _ = rollup_scores(db, target.model.id, now).await;
    }

    // Prune old raw samples so the table stays bounded.
    let cutoff = now - RESULT_RETENTION_SECS;
    let _ = sqlx::query("DELETE FROM model_probe_results WHERE created_at < ?1")
        .bind(cutoff)
        .execute(db)
        .await;

    summary
}

/// Insert one raw sample. Failures are non-fatal: benchmarking must never break
/// a chat turn or abort a sweep.
#[allow(clippy::too_many_arguments)]
async fn record_sample(
    db: &SqlitePool,
    model_id: i64,
    provider: &str,
    model_identifier: &str,
    probe_id: &str,
    responded: bool,
    passed: bool,
    latency_ms: Option<i64>,
    output_tokens: Option<i64>,
    tokens_per_sec: Option<f64>,
    error_class: Option<&str>,
    created_at: i64,
) {
    let _ = sqlx::query(
        "INSERT INTO model_probe_results
          (model_id, provider, model_identifier, probe_id, responded, passed,
           latency_ms, output_tokens, tokens_per_sec, error_class, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
    )
    .bind(model_id)
    .bind(provider)
    .bind(model_identifier)
    .bind(probe_id)
    .bind(responded as i64)
    .bind(passed as i64)
    .bind(latency_ms)
    .bind(output_tokens)
    .bind(tokens_per_sec)
    .bind(error_class)
    .bind(created_at)
    .execute(db)
    .await;
}

/// Probe id used for samples derived from real user turns rather than the
/// synthetic probe set. Kept distinct so the admin view can tell them apart, and
/// so they never contribute to the graded strength score.
pub const LIVE_TURN_PROBE_ID: &str = "live_turn";

/// Probe id used when Auto tried a model and it failed. Reliability-only: it
/// records a miss and nothing else.
pub const AUTO_FAILURE_PROBE_ID: &str = "auto_failover";

/// Record a real user turn as a benchmark sample: it counts as a response (so
/// it feeds reliability and speed) and as a pass, and its measured
/// tokens/second feeds the speed score. Graded strength is NOT affected — a
/// user turn says nothing about correctness.
///
/// `model_ref` is the internal `provider/identifier` form. Unknown or alias
/// refs (e.g. `logfare/auto`) are ignored rather than polluting the catalog.
///
/// Called off the request path (spawned), so a slow DB never delays a stream.
pub async fn record_live_turn(
    db: &SqlitePool,
    model_ref: &str,
    latency_ms: i64,
    output_tokens: Option<i64>,
) {
    let Some(model) = lookup_ref(db, model_ref).await else {
        return;
    };
    let tps = output_tokens
        .map(|n| n as f64 / (latency_ms.max(1) as f64 / 1000.0))
        .filter(|v| v.is_finite() && *v > 0.0);
    let now = crate::auth::now_unix();
    record_sample(
        db,
        model.id,
        &model.provider,
        &model.model_identifier,
        LIVE_TURN_PROBE_ID,
        true,
        true,
        Some(latency_ms),
        output_tokens,
        tps,
        None,
        now,
    )
    .await;
    let _ = rollup_scores(db, model.id, now).await;
}

/// Record that Auto tried a model and it failed (error, timeout, empty
/// response). Only reliability is affected — the model produced no answer, so
/// there is nothing to grade and no speed to measure.
pub async fn record_auto_failure(
    db: &SqlitePool,
    model_ref: &str,
    latency_ms: Option<i64>,
    error_class: &str,
) {
    let Some(model) = lookup_ref(db, model_ref).await else {
        return;
    };
    let now = crate::auth::now_unix();
    record_sample(
        db,
        model.id,
        &model.provider,
        &model.model_identifier,
        AUTO_FAILURE_PROBE_ID,
        false,
        false,
        latency_ms,
        None,
        None,
        Some(error_class),
        now,
    )
    .await;
    let _ = rollup_scores(db, model.id, now).await;
}

/// Resolve an internal `provider/identifier` ref to its catalog row. Refs that
/// don't name a real model (the `auto` alias, an unknown provider) return `None`.
async fn lookup_ref(db: &SqlitePool, model_ref: &str) -> Option<Model> {
    let (provider, identifier) = model_ref.split_once('/')?;
    if identifier == "auto" {
        return None;
    }
    crate::models::find_model(db, provider, identifier)
        .await
        .ok()
        .flatten()
        .filter(|m| m.supports_operation("chat"))
}

/// Spawn the background benchmark scheduler. It probes immediately on boot (so
/// Auto has data without waiting for the first interval) and then every
/// `interval`, sending ONE rotating probe to every enabled chat model per tick.
/// The returned handle is dropped deliberately — the task lives for the process
/// lifetime and is cancelled on shutdown with the runtime.
pub fn spawn_scheduler(db: SqlitePool, config: Arc<crate::config::Config>, interval: Duration) {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(interval);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut next_probe = 0usize;
        loop {
            ticker.tick().await;
            // Build the registry fresh each tick: endpoint rows/keys can change
            // while the process runs, and this avoids caching stale provider boxes.
            let providers = crate::providers::build_registry_db(&config, &db).await;
            let probe = &PROBES[next_probe % PROBES.len()];
            next_probe = next_probe.wrapping_add(1);
            match run_probe_tick(&db, &providers, probe).await {
                Ok(s) => tracing::info!(
                    probe = probe.id,
                    models = s.models,
                    passed = s.passed,
                    failures = s.failures,
                    "auto probe tick complete"
                ),
                Err(e) => {
                    tracing::warn!(error = %e, "auto probe tick failed; will retry next interval")
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grade_is_always_true_now_that_strength_is_manual_only() {
        // Probes no longer grade correctness — strength is admin-set. `grade` is
        // a compatibility no-op.
        assert!(grade("anything", "whatever"));
        assert!(grade("single_probe", ""));
    }

    #[test]
    fn probe_set_is_a_single_fixed_prompt() {
        assert_eq!(PROBES.len(), 1);
        assert_eq!(PROBES[0].id, "single_probe");
        // The prompt never changes, so speed + completion are measured against a
        // stable workload over time.
        assert!(!PROBES[0].prompt.is_empty());
    }

    #[test]
    fn speed_saturation_is_bounded() {
        // 1000 tok/s on a 96-token probe is ~96ms; still capped at 100 points.
        let capped = (1000.0_f64 / SPEED_SATURATION_TPS * 100.0).min(100.0);
        assert_eq!(capped, 100.0);
    }
}
