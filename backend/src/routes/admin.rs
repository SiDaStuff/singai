//! Admin routes. Every handler enforces `role == 'admin'` via `AdminUser`.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::{delete, get, patch, post, put};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};

use crate::admin::analytics::dashboard_stats;
use crate::admin::audit;
use crate::admin::service::{AdminService, LimitPatch};
use crate::errors::ApiError;
use crate::middleware::AuthUser;
use crate::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        // analytics
        .route("/api/admin/stats", get(stats))
        .route("/api/admin/guests", get(guest_stats))
        // users
        .route("/api/admin/users", get(list_users))
        .route("/api/admin/users/:id", get(get_user))
        .route("/api/admin/users/:id/suspend", post(suspend_user))
        .route("/api/admin/users/:id/reactivate", post(reactivate_user))
        .route("/api/admin/users/:id/role", patch(change_role))
        .route("/api/admin/users/:id", delete(delete_user))
        // models
        .route("/api/admin/models", get(list_models).post(create_model))
        .route(
            "/api/admin/models/:id",
            patch(update_model).delete(delete_model),
        )
        .route("/api/admin/models/:id/order", patch(set_model_order))
        .route("/api/admin/models/:id/enabled", patch(set_model_enabled))
        .route("/api/admin/models/:id/test", post(test_model_connection))
        .route("/api/admin/models/:id/default", patch(set_model_default))
        .route(
            "/api/admin/users/:id/models",
            get(user_models)
                .post(grant_model_post)
                .delete(revoke_all_models),
        )
        .route(
            "/api/admin/users/:id/models/:model_id",
            delete(revoke_model),
        )
        // tools
        .route("/api/admin/tools", get(list_tools))
        .route("/api/admin/tools/:tool_id/enabled", patch(set_tool_enabled))
        .route("/api/admin/tools/usage", get(tool_usage))
        .route(
            "/api/admin/users/:id/tools/:tool_id",
            put(set_user_tool).delete(clear_user_tool),
        )
        .route("/api/admin/models/default", patch(set_default_model))
        // limits
        .route(
            "/api/admin/users/:id/limits",
            get(get_user_limits).patch(update_user_limits),
        )
        // audit
        .route("/api/admin/audit", get(list_audit))
        // app settings (e.g. which model is used for image generation/editing)
        .route(
            "/api/admin/settings/:key",
            get(get_setting).patch(set_setting),
        )
        // provider endpoints (unified: built-ins + admin-defined)
        .route(
            "/api/admin/providers",
            get(list_provider_connections).post(create_provider_connection),
        )
        .route(
            "/api/admin/providers/:name",
            get(get_provider_connection)
                .patch(update_provider_connection)
                .delete(delete_provider_connection),
        )
        .route(
            "/api/admin/providers/:name/test",
            post(test_provider_connection),
        )
        // Multiple API keys per provider (Auto mode rotates through them)
        .route(
            "/api/admin/providers/:name/keys",
            get(list_provider_keys).post(add_provider_key),
        )
        .route(
            "/api/admin/providers/:name/keys/:key_id",
            delete(delete_provider_key).patch(set_provider_key_priority),
        )
        .route(
            "/api/admin/auto",
            get(get_auto_config).patch(set_auto_config),
        )
        // administrator-approved Auto model allowlist
        .route(
            "/api/admin/auto/models",
            get(get_auto_models).put(set_auto_models),
        )
        // benchmark results & on-demand probe runner
        .route("/api/admin/auto/scores", get(benchmark_scores))
        .route(
            "/api/admin/auto/probe-results",
            get(benchmark_probe_results),
        )
        .route(
            "/api/admin/auto/probe",
            post(benchmark_run_now).get(benchmark_run_stream),
        )
        // web search credit budgets (admin-tunable; no restart needed)
        .route(
            "/api/admin/web-search",
            get(get_web_search_config).patch(set_web_search_config),
        )
        // embedding model (Admin → Embedding settings): config + test + purge
        .route(
            "/api/admin/embedding",
            get(get_embedding_config).patch(set_embedding_config),
        )
        .route("/api/admin/embedding/test", post(test_embedding_connection))
        .route(
            "/api/admin/embedding/chunks",
            delete(clear_embedding_chunks),
        )
        // usage & credit management (Phase 3)
        .route(
            "/api/admin/credit/config",
            get(get_credit_config).patch(set_credit_config),
        )
        .route("/api/admin/credit/init/preview", get(credit_init_preview))
        .route("/api/admin/credit/init", post(credit_init_run))
        .route(
            "/api/admin/credit/rates",
            get(list_model_rates).post(publish_model_rate),
        )
        .route("/api/admin/credit/overages", get(list_overages))
        .route("/api/admin/users/:id/balance", get(get_balance))
        .route("/api/admin/users/:id/allowance", put(set_user_allowance))
        .route("/api/admin/users/:id/credit/grant", post(grant_credit))
        .route("/api/admin/users/:id/credit/adjust", post(adjust_credit))
        .route(
            "/api/admin/users/:id/credit/lots/:lot_id",
            delete(revoke_grant),
        )
        .route("/api/admin/users/:id/usage", get(user_usage_records))
        .route("/api/admin/users/:id/ledger", get(user_ledger))
}

// ---------------------------------------------------------------------------
// Auth guard: confirm the requesting user is an admin.
// ---------------------------------------------------------------------------
fn require_admin(user: &crate::auth::service::User) -> Result<(), ApiError> {
    if user.role == "admin" {
        Ok(())
    } else {
        Err(ApiError::forbidden("admin access required"))
    }
}

// ---------------------------------------------------------------------------
// DTOs
// ---------------------------------------------------------------------------
#[derive(Serialize)]
struct UserRowDto {
    id: i64,
    email: String,
    username: String,
    /// Human display name, separate from the unique username.
    name: String,
    role: String,
    status: String,
    email_verified: bool,
    created_at: i64,
    updated_at: i64,
}

impl From<crate::admin::service::AdminUserRow> for UserRowDto {
    fn from(u: crate::admin::service::AdminUserRow) -> Self {
        UserRowDto {
            id: u.id,
            email: u.email,
            username: u.username,
            name: u.name,
            role: u.role,
            status: u.status,
            email_verified: u.email_verified_at.is_some(),
            created_at: u.created_at,
            updated_at: u.updated_at,
        }
    }
}

#[derive(Deserialize)]
struct ListQuery {
    q: Option<String>,
}

#[derive(Deserialize)]
struct RoleReq {
    role: String,
}

#[derive(Deserialize)]
struct EnabledReq {
    enabled: bool,
}

#[derive(Deserialize)]
struct DefaultModelReq {
    model_id: i64,
}

#[derive(Deserialize)]
struct ModelGrantReq {
    model_id: i64,
}

// ---------------------------------------------------------------------------
// Analytics
// ---------------------------------------------------------------------------
async fn stats(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<crate::admin::analytics::DashboardStats>, ApiError> {
    require_admin(&user)?;
    let s = dashboard_stats(&state.db).await?;
    Ok(Json(s))
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------
async fn list_users(
    State(state): State<AppState>,
    Query(q): Query<ListQuery>,
    AuthUser(user): AuthUser,
) -> Result<Json<Vec<UserRowDto>>, ApiError> {
    require_admin(&user)?;
    let svc = AdminService::new(state.db);
    let rows = svc.list_users(q.q.as_deref()).await?;
    Ok(Json(rows.into_iter().map(Into::into).collect()))
}

async fn guest_stats(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_admin(&user)?;
    Ok(Json(AdminService::new(state.db).guest_stats().await?))
}

async fn get_user(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    AuthUser(user): AuthUser,
) -> Result<Json<UserRowDto>, ApiError> {
    require_admin(&user)?;
    let svc = AdminService::new(state.db);
    let u = svc.user_by_id(id).await?;
    Ok(Json(u.into()))
}

async fn suspend_user(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    AuthUser(user): AuthUser,
) -> Result<StatusCode, ApiError> {
    require_admin(&user)?;
    let svc = AdminService::new(state.db);
    svc.suspend_user(user.id, id).await?;
    Ok(StatusCode::OK)
}

async fn reactivate_user(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    AuthUser(user): AuthUser,
) -> Result<StatusCode, ApiError> {
    require_admin(&user)?;
    let svc = AdminService::new(state.db);
    svc.reactivate_user(user.id, id).await?;
    Ok(StatusCode::OK)
}

async fn change_role(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    AuthUser(user): AuthUser,
    Json(body): Json<RoleReq>,
) -> Result<StatusCode, ApiError> {
    require_admin(&user)?;
    let svc = AdminService::new(state.db);
    svc.change_role(user.id, id, &body.role).await?;
    Ok(StatusCode::OK)
}

async fn delete_user(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    AuthUser(user): AuthUser,
) -> Result<StatusCode, ApiError> {
    require_admin(&user)?;
    let svc = AdminService::new(state.db);
    svc.delete_user(user.id, id).await?;
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------
async fn list_models(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<Vec<crate::models::Model>>, ApiError> {
    require_admin(&user)?;
    let svc = AdminService::new(state.db);
    let rows = svc.list_models().await?;
    Ok(Json(rows))
}

async fn set_model_enabled(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    AuthUser(user): AuthUser,
    Json(body): Json<EnabledReq>,
) -> Result<StatusCode, ApiError> {
    require_admin(&user)?;
    let svc = AdminService::new(state.db);
    svc.set_model_enabled(user.id, id, body.enabled).await?;
    Ok(StatusCode::OK)
}

async fn user_models(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    AuthUser(user): AuthUser,
) -> Result<Json<Vec<crate::models::Model>>, ApiError> {
    require_admin(&user)?;
    let svc = AdminService::new(state.db);
    let rows = svc.user_models(id).await?;
    Ok(Json(rows))
}

async fn grant_model_post(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    AuthUser(user): AuthUser,
    Json(body): Json<ModelGrantReq>,
) -> Result<StatusCode, ApiError> {
    require_admin(&user)?;
    let svc = AdminService::new(state.db);
    svc.grant_model(user.id, id, body.model_id).await?;
    Ok(StatusCode::OK)
}

async fn revoke_model(
    State(state): State<AppState>,
    Path((id, model_id)): Path<(i64, i64)>,
    AuthUser(user): AuthUser,
) -> Result<StatusCode, ApiError> {
    require_admin(&user)?;
    let svc = AdminService::new(state.db);
    svc.revoke_model(user.id, id, model_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn revoke_all_models(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    AuthUser(user): AuthUser,
) -> Result<StatusCode, ApiError> {
    require_admin(&user)?;
    let svc = AdminService::new(state.db);
    svc.user_by_id(id).await?;
    svc.revoke_all_models(user.id, id).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn set_default_model(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(body): Json<DefaultModelReq>,
) -> Result<StatusCode, ApiError> {
    require_admin(&user)?;
    let svc = AdminService::new(state.db);
    svc.set_default_model(user.id, body.model_id).await?;
    Ok(StatusCode::OK)
}

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------
async fn get_user_limits(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    AuthUser(user): AuthUser,
) -> Result<Json<crate::usage::UserLimits>, ApiError> {
    require_admin(&user)?;
    let svc = AdminService::new(state.db);
    let limits = svc.get_user_limits(id).await?;
    Ok(Json(limits))
}

async fn update_user_limits(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    AuthUser(user): AuthUser,
    Json(body): Json<LimitPatch>,
) -> Result<StatusCode, ApiError> {
    require_admin(&user)?;
    let svc = AdminService::new(state.db);
    svc.update_user_limits(user.id, id, &body).await?;
    Ok(StatusCode::OK)
}

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------
#[derive(Serialize)]
struct AuditDto {
    id: i64,
    admin_user_id: i64,
    action: String,
    target_user_id: Option<i64>,
    details: Option<String>,
    created_at: i64,
}

async fn list_audit(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<Vec<AuditDto>>, ApiError> {
    require_admin(&user)?;
    let rows = sqlx::query_as::<_, (i64, i64, String, Option<i64>, Option<String>, i64)>(
        "SELECT id, admin_user_id, action, target_user_id, details, created_at
         FROM admin_audit_logs ORDER BY created_at DESC LIMIT 200",
    )
    .fetch_all(&state.db)
    .await
    .map_err(|_| ApiError::internal())?;

    Ok(Json(
        rows.into_iter()
            .map(
                |(id, admin_user_id, action, target_user_id, details, created_at)| AuditDto {
                    id,
                    admin_user_id,
                    action,
                    target_user_id,
                    details,
                    created_at,
                },
            )
            .collect(),
    ))
}

// ---------------------------------------------------------------------------
// App settings (which model is used for image generation / editing)
// ---------------------------------------------------------------------------
async fn get_auto_config(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<crate::auto_router::AutoRouterConfig>, ApiError> {
    require_admin(&user)?;
    Ok(Json(
        crate::auto_router::AutoRouterConfig::load(&state.db).await,
    ))
}

async fn set_auto_config(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(body): Json<crate::auto_router::AutoRouterConfig>,
) -> Result<Json<crate::auto_router::AutoRouterConfig>, ApiError> {
    require_admin(&user)?;
    let cfg = body.validated().map_err(ApiError::bad_request)?;
    let json = serde_json::to_string(&cfg).map_err(|_| ApiError::internal())?;
    sqlx::query(
        "INSERT INTO app_config (key, value, updated_at) VALUES ('auto_router_config', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    )
    .bind(&json)
    .bind(crate::auth::now_unix())
    .execute(&state.db)
    .await
    .map_err(|_| ApiError::internal())?;
    audit::log(
        &state.db,
        user.id,
        "auto_router.config_changed",
        None,
        Some(&serde_json::json!({ "config": cfg })),
    )
    .await
    .ok();
    Ok(Json(cfg))
}

#[derive(serde::Deserialize)]
struct SettingValue {
    /// Empty string clears the override (falls back to catalog resolution).
    #[serde(default)]
    value: String,
}

// ---------------------------------------------------------------------------
// Auto model allowlist
// ---------------------------------------------------------------------------
/// The administrator-approved set of models Auto mode may pick from. An empty
/// list permits all enabled, configured streaming chat models.
async fn get_auto_models(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<Vec<i64>>, ApiError> {
    require_admin(&user)?;
    Ok(Json(crate::models::auto_model_ids(&state.db).await?))
}

#[derive(serde::Deserialize)]
struct AutoModelsReq {
    model_ids: Vec<i64>,
}

async fn set_auto_models(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(body): Json<AutoModelsReq>,
) -> Result<Json<Vec<i64>>, ApiError> {
    require_admin(&user)?;
    crate::models::set_auto_model_ids(&state.db, &body.model_ids).await?;
    audit::log(
        &state.db,
        user.id,
        "auto_models.updated",
        None,
        Some(&serde_json::json!({ "model_ids": body.model_ids })),
    )
    .await
    .ok();
    Ok(Json(crate::models::auto_model_ids(&state.db).await?))
}

// ---------------------------------------------------------------------------
// Benchmark (auto probe)
// ---------------------------------------------------------------------------
/// Rolled-up benchmark scores for every model, newest first.
async fn benchmark_scores(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<Vec<crate::auto_probe::ModelScoreEntry>>, ApiError> {
    require_admin(&user)?;
    Ok(Json(crate::auto_probe::list_scores(&state.db).await?))
}

/// Recent probe raw results, optionally filtered to one model.
async fn benchmark_probe_results(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Query(params): Query<BenchmarkProbeResultsQuery>,
) -> Result<Json<Vec<crate::auto_probe::ProbeResultEntry>>, ApiError> {
    require_admin(&user)?;
    // ?model_id=N filters to one model; absent means all models.
    Ok(Json(
        crate::auto_probe::list_results(&state.db, params.model_id, 100).await?,
    ))
}

#[derive(serde::Deserialize)]
struct BenchmarkProbeResultsQuery {
    model_id: Option<i64>,
}

/// Manually trigger a full probe sweep. Runs immediately and returns a summary.
async fn benchmark_run_now(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<crate::auto_probe::ProbeRunSummary>, ApiError> {
    require_admin(&user)?;
    let providers = crate::providers::build_registry_db(&state.config, &state.db).await;
    let summary = crate::auto_probe::run_probe_sweep(&state.db, &providers).await?;
    audit::log(
        &state.db,
        user.id,
        "auto_probe.manual_run",
        None,
        Some(&serde_json::json!({
            "models": summary.models,
            "probes": summary.probes,
            "passed": summary.passed,
            "failures": summary.failures,
        })),
    )
    .await
    .ok();
    Ok(Json(summary))
}

/// Stream a MANUAL benchmark sweep as server-sent events so the admin UI shows
/// live progress (which model + probe is being measured) and, on completion, the
/// ranked per-model scores. `GET /api/admin/auto/probe`.
///
/// Events:
///   * `start`    — `{ models: [{model_id, provider, identifier}] }` (the chat-
///     capable, configured models that will be probed).
///   * `probe`    — `{ model_ref, probe_id, passed, responded }` per finished
///     probe, so the UI can tick each model's row as it is measured.
///   * complete — measured scores plus the actual Auto choice for a short
///     low-effort text request using the saved configuration.
async fn benchmark_run_stream(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<axum::response::Response, ApiError> {
    use axum::response::sse::{Event, KeepAlive, Sse as SseResponse};

    require_admin(&user)?;
    let providers = crate::providers::build_registry_db(&state.config, &state.db).await;

    // Who will be measured, so the UI can render the table before the first result.
    let targets = crate::auto_probe::probe_target_models(&state.db, &providers).await;
    let start_payload = serde_json::json!({
        "models": targets.iter().map(|m| serde_json::json!({
            "model_id": m.id,
            "provider": m.provider,
            "identifier": m.model_identifier,
        })).collect::<Vec<_>>(),
    });

    let (tx, rx) = tokio::sync::mpsc::unbounded_channel::<Event>();
    let db = state.db.clone();

    // Run the sweep on a spawned task (it may take many seconds with a 25s probe
    // timeout); every finished probe is forwarded as a `probe` event, and the
    // final `complete` event carries the ranked scores.
    tokio::spawn(async move {
        let _ = tx.send(
            Event::default()
                .event("start")
                .data(start_payload.to_string()),
        );
        let summary = crate::auto_probe::run_probe_sweep_cb(
            &db,
            &providers,
            |model_ref, probe_id, responded, passed| {
                let _ = tx.send(
                    Event::default().event("probe").data(
                        serde_json::json!({
                            "model_ref": model_ref,
                            "probe_id": probe_id,
                            "responded": responded,
                            "passed": passed,
                        })
                        .to_string(),
                    ),
                );
            },
        )
        .await;

        match summary {
            Ok(summary) => {
                // Read the freshly rolled-up scores (the sweep just persisted them),
                // sorted by the same measured ranking the UI should show.
                let ranking = crate::auto_probe::list_scores(&db)
                    .await
                    .unwrap_or_default();
                // Benchmark order alone says nothing about the approved Auto pick.
                let pick = crate::routes::chat::resolve_auto_candidates(
                    &state,
                    &providers,
                    user.id,
                    false,
                    Some("low"),
                    None,
                    "Hello",
                    Some(1502),
                )
                .await
                .ok()
                .and_then(|resolution| {
                    targets
                        .iter()
                        .find(|m| {
                            format!("{}/{}", m.provider, m.model_identifier)
                                == resolution.primary_ref
                        })
                        .map(|m| m.id)
                });
                let complete = serde_json::json!({
                    "auto_pick_id": pick,
                    "summary": {
                        "models": summary.models,
                        "probes": summary.probes,
                        "responded": summary.responded,
                        "passed": summary.passed,
                        "failures": summary.failures,
                    },
                    "ranking": ranking.iter().map(|s| serde_json::json!({
                        "model_id": s.model_id,
                        "speed": s.speed,
                        "reliability": s.reliability,
                        "samples": s.samples,
                        "avg_latency_ms": s.avg_latency_ms,
                        "avg_tokens_per_sec": s.avg_tokens_per_sec,
                    })).collect::<Vec<_>>(),
                });
                let _ = tx.send(
                    Event::default()
                        .event("complete")
                        .data(complete.to_string()),
                );
            }
            Err(_) => {
                let _ =
                    tx.send(Event::default().event("error").data(
                        serde_json::json!({ "message": "benchmark sweep failed" }).to_string(),
                    ));
            }
        }
    });

    // Poll the mpsc receiver as an SSE stream: unfold maps each received Event
    // to Ok(Event) (Infallible), and None ends the stream after the spawned
    // sweep task sends its final event and drops the sender.
    let stream = futures::stream::unfold(rx, |mut rx| async move {
        rx.recv()
            .await
            .map(|ev| (Ok::<Event, std::convert::Infallible>(ev), rx))
    });
    let mut response = SseResponse::new(stream)
        .keep_alive(KeepAlive::new().interval(std::time::Duration::from_secs(15)))
        .into_response();
    let headers = response.headers_mut();
    headers.insert(
        axum::http::header::CONTENT_TYPE,
        axum::http::HeaderValue::from_static("text/event-stream"),
    );
    headers.insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-store, no-transform"),
    );
    headers.insert(
        axum::http::HeaderName::from_static("x-accel-buffering"),
        axum::http::HeaderValue::from_static("no"),
    );
    Ok(response)
}

async fn get_setting(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(key): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_admin(&user)?;
    let value: Option<String> = sqlx::query_scalar("SELECT value FROM app_config WHERE key = ?")
        .bind(&key)
        .fetch_optional(&state.db)
        .await
        .map_err(|_| ApiError::internal())?;
    Ok(Json(
        serde_json::json!({ "key": key, "value": value.unwrap_or_default() }),
    ))
}

async fn set_setting(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Path(key): Path<String>,
    Json(body): Json<SettingValue>,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_admin(&user)?;
    // Only allow keys we intentionally expose; prevents arbitrary config writes.
    if key != "image_generation_model" && key != "image_editing_model" {
        return Err(ApiError::bad_request("unknown setting"));
    }
    let value = body.value.trim();
    if value.is_empty() {
        // Clear the override → tools fall back to catalog resolution.
        sqlx::query("DELETE FROM app_config WHERE key = ?")
            .bind(&key)
            .execute(&state.db)
            .await
            .map_err(|_| ApiError::internal())?;
    } else {
        if value.split_once('/').is_none() {
            return Err(ApiError::bad_request("must be 'provider/identifier'"));
        }
        sqlx::query(
            "INSERT INTO app_config (key, value, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        )
        .bind(&key)
        .bind(value)
        .bind(crate::auth::now_unix())
        .execute(&state.db)
        .await
        .map_err(|_| ApiError::internal())?;
    }
    Ok(Json(serde_json::json!({ "key": key, "value": value })))
}

// ---------------------------------------------------------------------------
// Dynamic model management DTOs + handlers
// ---------------------------------------------------------------------------
#[derive(Deserialize)]
struct CreateModelReq {
    provider: String,
    model_identifier: String,
    display_name: String,
    endpoint_operation: String,
    /// Optional list of ALL operations this model supports (e.g. chat + image_generation).
    #[serde(default)]
    endpoint_operations: Option<Vec<String>>,
    enabled: bool,
    input_modalities: Vec<String>,
    output_modalities: Vec<String>,
    context_window: Option<i64>,
    max_output_tokens: Option<i64>,
    supports_streaming: bool,
    supports_tools: bool,
    sort_order: i64,
    /// Owner-supplied capability score (0–100), typically pasted from the
    /// provider's listing. Overrides the probe-graded strength in Auto routing.
    #[serde(default)]
    manual_strength: Option<f64>,
}

#[derive(Deserialize)]
struct UpdateModelReq {
    display_name: String,
    endpoint_operation: String,
    #[serde(default)]
    endpoint_operations: Option<Vec<String>>,
    input_modalities: Vec<String>,
    output_modalities: Vec<String>,
    context_window: Option<i64>,
    max_output_tokens: Option<i64>,
    supports_streaming: bool,
    supports_tools: bool,
    /// `None` clears the manual score; 0–100 sets it.
    #[serde(default)]
    manual_strength: Option<f64>,
}

#[derive(Deserialize)]
struct OrderReq {
    sort_order: i64,
}

async fn create_model(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(body): Json<CreateModelReq>,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_admin(&user)?;
    let svc = AdminService::new(state.db);
    let id = svc
        .create_model(
            user.id,
            &body.provider,
            &body.model_identifier,
            &body.display_name,
            &body.endpoint_operation,
            body.endpoint_operations.as_deref(),
            body.enabled,
            serde_json::to_value(&body.input_modalities).map_err(|_| ApiError::internal())?,
            serde_json::to_value(&body.output_modalities).map_err(|_| ApiError::internal())?,
            body.context_window,
            body.max_output_tokens,
            body.supports_streaming,
            body.supports_tools,
            body.sort_order,
            body.manual_strength,
        )
        .await?;
    Ok(Json(serde_json::json!({ "id": id })))
}

async fn update_model(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    AuthUser(user): AuthUser,
    Json(body): Json<UpdateModelReq>,
) -> Result<StatusCode, ApiError> {
    require_admin(&user)?;
    let svc = AdminService::new(state.db);
    svc.update_model(
        user.id,
        id,
        &body.display_name,
        &body.endpoint_operation,
        body.endpoint_operations.as_deref(),
        serde_json::to_value(&body.input_modalities).map_err(|_| ApiError::internal())?,
        serde_json::to_value(&body.output_modalities).map_err(|_| ApiError::internal())?,
        body.context_window,
        body.max_output_tokens,
        body.supports_streaming,
        body.supports_tools,
        body.manual_strength,
    )
    .await?;
    Ok(StatusCode::OK)
}

async fn delete_model(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    AuthUser(user): AuthUser,
) -> Result<StatusCode, ApiError> {
    require_admin(&user)?;
    let svc = AdminService::new(state.db);
    svc.delete_model(user.id, id).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn set_model_order(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    AuthUser(user): AuthUser,
    Json(body): Json<OrderReq>,
) -> Result<StatusCode, ApiError> {
    require_admin(&user)?;
    let svc = AdminService::new(state.db);
    svc.set_model_sort(user.id, id, body.sort_order).await?;
    Ok(StatusCode::OK)
}

async fn test_model_connection(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    AuthUser(user): AuthUser,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_admin(&user)?;
    let svc = AdminService::new(state.db);
    Ok(Json(svc.test_model_connection(id).await?))
}

async fn set_model_default(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    AuthUser(user): AuthUser,
) -> Result<StatusCode, ApiError> {
    require_admin(&user)?;
    let svc = AdminService::new(state.db);
    svc.set_default_flag(user.id, id).await?;
    Ok(StatusCode::OK)
}

// ---------------------------------------------------------------------------
// Tool administration DTOs + handlers
// ---------------------------------------------------------------------------
async fn list_tools(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<Vec<crate::tools::admin::ToolAdminEntry>>, ApiError> {
    require_admin(&user)?;
    let svc = AdminService::new(state.db);
    Ok(Json(svc.list_tools().await?))
}

async fn set_tool_enabled(
    State(state): State<AppState>,
    Path(tool_id): Path<String>,
    AuthUser(user): AuthUser,
    Json(body): Json<EnabledReq>,
) -> Result<StatusCode, ApiError> {
    require_admin(&user)?;
    let svc = AdminService::new(state.db.clone());
    svc.set_tool_enabled(user.id, &tool_id, body.enabled)
        .await?;
    // Apply the kill-switch immediately: the registry caches global tool state
    // once at startup, so without this the toggle only takes effect on restart.
    state.tools.reload_tool_states(&state.db).await;
    Ok(StatusCode::OK)
}

async fn tool_usage(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<Vec<(String, i64, i64)>>, ApiError> {
    require_admin(&user)?;
    let svc = AdminService::new(state.db);
    Ok(Json(svc.tool_usage().await?))
}

async fn set_user_tool(
    State(state): State<AppState>,
    Path((user_id, tool_id)): Path<(i64, String)>,
    AuthUser(user): AuthUser,
    Json(body): Json<EnabledReq>,
) -> Result<StatusCode, ApiError> {
    require_admin(&user)?;
    let svc = AdminService::new(state.db);
    svc.set_user_tool(user.id, user_id, &tool_id, body.enabled)
        .await?;
    Ok(StatusCode::OK)
}

async fn clear_user_tool(
    State(state): State<AppState>,
    Path((user_id, tool_id)): Path<(i64, String)>,
    AuthUser(user): AuthUser,
) -> Result<StatusCode, ApiError> {
    require_admin(&user)?;
    let svc = AdminService::new(state.db);
    svc.clear_user_tool(user.id, user_id, &tool_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------------------
// Inference endpoints (unified provider administration)
//
// Every inference endpoint - the two built-ins and any endpoint an administrator
// adds - is one row in `provider_connections`, driven by the single
// OpenAI-compatible adapter. These routes are the only way to manage them.
// ---------------------------------------------------------------------------
async fn list_provider_connections(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<Vec<crate::providers::endpoints::EndpointDto>>, ApiError> {
    require_admin(&user)?;
    let rows = crate::providers::endpoints::load_rows(&state.db)
        .await
        .map_err(|_| ApiError::internal())?;
    let mut out = Vec::with_capacity(rows.len());
    for row in &rows {
        let mut dto = crate::providers::endpoints::to_dto(row);
        // Populate the rotation-key count so the admin sees how many keys each
        // provider has (beyond the primary key on the endpoint row).
        if let Ok(keys) = crate::providers::endpoints::list_keys(&state.db, &row.provider).await {
            dto.extra_key_count = keys.len() as i64;
        }
        out.push(dto);
    }
    Ok(Json(out))
}

async fn get_provider_connection(
    State(state): State<AppState>,
    Path(name): Path<String>,
    AuthUser(user): AuthUser,
) -> Result<Json<crate::providers::endpoints::EndpointDto>, ApiError> {
    require_admin(&user)?;
    let rows = crate::providers::endpoints::load_rows(&state.db)
        .await
        .map_err(|_| ApiError::internal())?;
    let row = rows
        .iter()
        .find(|r| r.provider == name)
        .ok_or_else(|| ApiError::not_found("endpoint"))?;
    Ok(Json(crate::providers::endpoints::to_dto(row)))
}

/// Create a new endpoint. The name is the stable provider key used by models.
async fn create_provider_connection(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(body): Json<crate::providers::endpoints::EndpointInput>,
) -> Result<Json<crate::providers::endpoints::EndpointDto>, ApiError> {
    require_admin(&user)?;
    let name = body
        .name
        .as_deref()
        .ok_or_else(|| ApiError::bad_request("endpoint name is required"))?;
    let cipher = state
        .config
        .credential_master_key
        .map(crate::providers::credentials::CredentialCipherkey::from_key);
    let row = crate::providers::endpoints::upsert(&state.db, cipher.as_ref(), name, &body)
        .await
        .map_err(ApiError::bad_request)?;
    audit::log(
        &state.db,
        user.id,
        "provider.created",
        None,
        Some(&serde_json::json!({ "provider": row.provider })),
    )
    .await
    .ok();
    Ok(Json(crate::providers::endpoints::to_dto(&row)))
}

async fn update_provider_connection(
    State(state): State<AppState>,
    Path(name): Path<String>,
    AuthUser(user): AuthUser,
    Json(body): Json<crate::providers::endpoints::EndpointInput>,
) -> Result<Json<crate::providers::endpoints::EndpointDto>, ApiError> {
    require_admin(&user)?;
    let cipher = state
        .config
        .credential_master_key
        .map(crate::providers::credentials::CredentialCipherkey::from_key);
    let row = crate::providers::endpoints::upsert(&state.db, cipher.as_ref(), &name, &body)
        .await
        .map_err(ApiError::bad_request)?;
    audit::log(
        &state.db,
        user.id,
        "provider.updated",
        None,
        Some(&serde_json::json!({ "provider": row.provider })),
    )
    .await
    .ok();
    Ok(Json(crate::providers::endpoints::to_dto(&row)))
}

async fn delete_provider_connection(
    State(state): State<AppState>,
    Path(name): Path<String>,
    AuthUser(user): AuthUser,
) -> Result<StatusCode, ApiError> {
    require_admin(&user)?;
    let name = crate::providers::endpoints::normalize_name(&name).map_err(ApiError::bad_request)?;
    let models = crate::providers::endpoints::model_count(&state.db, &name)
        .await
        .map_err(ApiError::bad_request)?;
    if models > 0 {
        return Err(ApiError::conflict(format!(
            "endpoint is used by {models} model(s); delete or move them first"
        )));
    }
    let deleted = crate::providers::endpoints::delete(&state.db, &name)
        .await
        .map_err(ApiError::bad_request)?;
    if !deleted {
        return Err(ApiError::not_found("endpoint"));
    }
    audit::log(
        &state.db,
        user.id,
        "provider.deleted",
        None,
        Some(&serde_json::json!({ "provider": name })),
    )
    .await
    .ok();
    Ok(StatusCode::NO_CONTENT)
}

/// Probe an endpoint with a minimal non-streaming completion so an administrator
/// can verify a key/base URL before enabling it. Never returns the key.
async fn test_provider_connection(
    State(state): State<AppState>,
    Path(name): Path<String>,
    AuthUser(user): AuthUser,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_admin(&user)?;
    let registry = crate::providers::build_registry_db(&state.config, &state.db).await;
    let provider = registry.get(&name).ok_or_else(|| {
        ApiError::bad_request("endpoint is not configured (missing key or disabled)")
    })?;
    let model = sqlx::query_scalar::<_, String>(
        "SELECT model_identifier FROM models WHERE provider = ? AND enabled = 1
         ORDER BY sort_order LIMIT 1",
    )
    .bind(&name)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten()
    .unwrap_or_else(|| "auto".to_string());
    let req = crate::providers::ChatRequest {
        public_progress: false,
        model,
        messages: vec![crate::providers::ChatMessage::new(
            crate::providers::ChatRole::User,
            "Reply with the single word: ok",
        )],
        max_output_tokens: Some(16),
        think_more: false,
        reasoning_effort: None,
        tools: None,
    };
    match provider.complete(req).await {
        Ok(done) => Ok(Json(serde_json::json!({
            "ok": true,
            "note": format!("endpoint responded ({} chars)", done.content.chars().count()),
        }))),
        Err(e) => Ok(Json(serde_json::json!({
            "ok": false,
            "note": e.to_string(),
        }))),
    }
}

// ---------------------------------------------------------------------------
// Multiple API keys per provider
//
// An administrator can store several keys for one endpoint. Auto mode rotates
// through them on a transient failure so a single bad/rate-limited key never
// breaks the stream. Keys are encrypted at rest and never returned by the API.
// ---------------------------------------------------------------------------
async fn list_provider_keys(
    State(state): State<AppState>,
    Path(name): Path<String>,
    AuthUser(user): AuthUser,
) -> Result<Json<Vec<crate::providers::endpoints::ProviderKeyDto>>, ApiError> {
    require_admin(&user)?;
    let keys = crate::providers::endpoints::list_keys(&state.db, &name)
        .await
        .map_err(|_| ApiError::internal())?;
    Ok(Json(keys))
}

async fn add_provider_key(
    State(state): State<AppState>,
    Path(name): Path<String>,
    AuthUser(user): AuthUser,
    Json(body): Json<crate::providers::endpoints::ProviderKeyInput>,
) -> Result<Json<crate::providers::endpoints::ProviderKeyDto>, ApiError> {
    require_admin(&user)?;
    let cipher = state
        .config
        .credential_master_key
        .map(crate::providers::credentials::CredentialCipherkey::from_key);
    // The path segment is authoritative for which provider the key belongs to.
    let input = crate::providers::endpoints::ProviderKeyInput {
        provider: name.clone(),
        ..body
    };
    let dto = crate::providers::endpoints::add_key(&state.db, cipher.as_ref(), &input)
        .await
        .map_err(ApiError::bad_request)?;
    audit::log(
        &state.db,
        user.id,
        "provider.key_added",
        None,
        Some(&serde_json::json!({ "provider": name, "key_id": dto.id })),
    )
    .await
    .ok();
    Ok(Json(dto))
}

async fn delete_provider_key(
    State(state): State<AppState>,
    Path((name, key_id)): Path<(String, i64)>,
    AuthUser(user): AuthUser,
) -> Result<StatusCode, ApiError> {
    require_admin(&user)?;
    let removed = crate::providers::endpoints::delete_key(&state.db, key_id)
        .await
        .map_err(|_| ApiError::internal())?;
    if !removed {
        return Err(ApiError::not_found("provider key"));
    }
    audit::log(
        &state.db,
        user.id,
        "provider.key_deleted",
        None,
        Some(&serde_json::json!({ "provider": name, "key_id": key_id })),
    )
    .await
    .ok();
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct KeyPriorityReq {
    priority: i64,
}

async fn set_provider_key_priority(
    State(state): State<AppState>,
    Path((name, key_id)): Path<(String, i64)>,
    AuthUser(user): AuthUser,
    Json(body): Json<KeyPriorityReq>,
) -> Result<StatusCode, ApiError> {
    require_admin(&user)?;
    crate::providers::endpoints::set_key_priority(&state.db, key_id, body.priority)
        .await
        .map_err(ApiError::bad_request)?;
    audit::log(
        &state.db,
        user.id,
        "provider.key_reordered",
        None,
        Some(&serde_json::json!({ "provider": name, "key_id": key_id, "priority": body.priority })),
    )
    .await
    .ok();
    Ok(StatusCode::OK)
}
// ---------------------------------------------------------------------------
// Web search credit budgets
//
// The monthly Tavily allowance is a hard provider limit, so it must be tunable
// without a redeploy. Values live in `app_config` and are read by the tool on
// every call; the environment remains the fallback.
// ---------------------------------------------------------------------------
#[derive(Debug, serde::Serialize, serde::Deserialize)]
struct WebSearchConfigDto {
    /// Monthly credits available across all users.
    global_credit_limit: u64,
    /// Monthly credits available to one account.
    per_user_credit_limit: u64,
    /// How long a cached result is reused (seconds).
    cache_ttl_seconds: u64,
    /// Whether cached results remain readable after the budget is exhausted.
    allow_cache_when_exhausted: bool,
    /// Whether a Tavily key is configured (the key itself is never returned).
    api_key_configured: bool,
}

async fn get_web_search_config(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<WebSearchConfigDto>, ApiError> {
    require_admin(&user)?;
    let cfg =
        crate::tools::definitions::web_search::effective_config(&state.db, &state.config).await;
    Ok(Json(WebSearchConfigDto {
        global_credit_limit: cfg.global_credit_limit,
        per_user_credit_limit: cfg.per_user_credit_limit,
        cache_ttl_seconds: cfg.cache_ttl_seconds,
        allow_cache_when_exhausted: cfg.allow_cache_when_exhausted,
        api_key_configured: cfg.api_key.is_some(),
    }))
}

async fn set_web_search_config(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(body): Json<WebSearchConfigDto>,
) -> Result<Json<WebSearchConfigDto>, ApiError> {
    require_admin(&user)?;
    if body.global_credit_limit == 0 {
        return Err(ApiError::bad_request(
            "global_credit_limit must be greater than 0",
        ));
    }
    if body.per_user_credit_limit == 0 {
        return Err(ApiError::bad_request(
            "per_user_credit_limit must be greater than 0",
        ));
    }
    if body.cache_ttl_seconds < 60 {
        return Err(ApiError::bad_request(
            "cache_ttl_seconds must be at least 60",
        ));
    }
    let pairs = [
        (
            "web_search_global_credit_limit",
            body.global_credit_limit.to_string(),
        ),
        (
            "web_search_per_user_credit_limit",
            body.per_user_credit_limit.to_string(),
        ),
        (
            "web_search_cache_ttl_seconds",
            body.cache_ttl_seconds.to_string(),
        ),
        (
            "web_search_allow_cache_when_exhausted",
            body.allow_cache_when_exhausted.to_string(),
        ),
    ];
    for (key, value) in pairs {
        sqlx::query(
            "INSERT INTO app_config (key, value, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        )
        .bind(key)
        .bind(&value)
        .bind(crate::auth::now_unix())
        .execute(&state.db)
        .await
        .map_err(|_| ApiError::internal())?;
    }
    audit::log(
        &state.db,
        user.id,
        "web_search.config_changed",
        None,
        Some(&serde_json::json!({
            "global_credit_limit": body.global_credit_limit,
            "per_user_credit_limit": body.per_user_credit_limit,
        })),
    )
    .await
    .ok();
    let cfg =
        crate::tools::definitions::web_search::effective_config(&state.db, &state.config).await;
    Ok(Json(WebSearchConfigDto {
        global_credit_limit: cfg.global_credit_limit,
        per_user_credit_limit: cfg.per_user_credit_limit,
        cache_ttl_seconds: cfg.cache_ttl_seconds,
        allow_cache_when_exhausted: cfg.allow_cache_when_exhausted,
        api_key_configured: cfg.api_key.is_some(),
    }))
}

// ---------------------------------------------------------------------------
// Usage & credit management (Phase 3)
// ---------------------------------------------------------------------------

#[derive(Serialize)]
struct CreditConfigDto {
    default_weekly_allowance: i64,
    default_five_hour_allowance: i64,
    default_weekly_images: i64,
    warning_threshold_pct: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreditConfigReq {
    default_weekly_allowance: Option<i64>,
    default_five_hour_allowance: Option<i64>,
    default_weekly_images: Option<i64>,
    warning_threshold_pct: Option<i64>,
}

async fn get_credit_config(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<CreditConfigDto>, ApiError> {
    require_admin(&user)?;
    Ok(Json(CreditConfigDto {
        default_weekly_allowance: crate::usage::wallet::default_weekly_allowance(&state.db).await,
        default_five_hour_allowance: crate::usage::wallet::config_i64(
            &state.db,
            "credit_default_five_hour_allowance",
            0,
        )
        .await,
        default_weekly_images: crate::usage::wallet::config_i64(
            &state.db,
            "credit_default_weekly_images",
            10,
        )
        .await,
        warning_threshold_pct: crate::usage::wallet::warning_threshold_pct(&state.db).await,
    }))
}

async fn set_credit_config(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(body): Json<CreditConfigReq>,
) -> Result<Json<CreditConfigDto>, ApiError> {
    require_admin(&user)?;
    let values = [
        (
            "credit_default_weekly_allowance",
            body.default_weekly_allowance,
        ),
        (
            "credit_default_five_hour_allowance",
            body.default_five_hour_allowance,
        ),
        ("credit_default_weekly_images", body.default_weekly_images),
        ("credit_warning_threshold_pct", body.warning_threshold_pct),
    ];
    if values.iter().any(|(_, value)| value.is_some_and(|v| v < 0)) {
        return Err(ApiError::bad_request("Credit settings cannot be negative"));
    }
    if body.warning_threshold_pct.is_some_and(|v| v > 100) {
        return Err(ApiError::bad_request("Threshold must be between 0 and 100"));
    }
    let mut tx = state.db.begin().await.map_err(|_| ApiError::internal())?;
    for (key, value) in values {
        if let Some(amount) = value {
            sqlx::query("INSERT INTO app_config(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
                .bind(key).bind(amount.to_string()).execute(&mut *tx).await.map_err(|_| ApiError::internal())?;
        }
    }
    tx.commit().await.map_err(|_| ApiError::internal())?;
    audit::log(
        &state.db,
        user.id,
        "credit.config_changed",
        None,
        Some(&serde_json::json!({
            "default_weekly_allowance": body.default_weekly_allowance,
            "default_five_hour_allowance": body.default_five_hour_allowance,
            "default_weekly_images": body.default_weekly_images,
            "warning_threshold_pct": body.warning_threshold_pct,
        })),
    )
    .await?;
    get_credit_config(State(state), AuthUser(user)).await
}

#[derive(Serialize)]
struct InitPreviewDto {
    period_key: String,
    accounts: i64,
    amount_per_account: i64,
}

async fn credit_init_preview(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<InitPreviewDto>, ApiError> {
    require_admin(&user)?;
    let now = crate::auth::now_unix();
    Ok(Json(InitPreviewDto {
        period_key: crate::usage::wallet::period_key(now),
        accounts: crate::usage::wallet::initialization_preview(&state.db, now)
            .await
            .map_err(|_| ApiError::internal())?,
        amount_per_account: crate::usage::wallet::default_weekly_allowance(&state.db).await,
    }))
}

#[derive(Serialize)]
struct InitResultDto {
    accounts_initialized: i64,
    credits_granted: i64,
}

async fn credit_init_run(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<InitResultDto>, ApiError> {
    require_admin(&user)?;
    let now = crate::auth::now_unix();
    let (accounts_initialized, credits_granted) =
        crate::usage::wallet::initialize_existing_accounts(&state.db, user.id, now)
            .await
            .map_err(|_| ApiError::internal())?;
    audit::log(
        &state.db,
        user.id,
        "credit.accounts_initialized",
        None,
        Some(&serde_json::json!({
            "accounts": accounts_initialized,
            "credits": credits_granted,
            "period": crate::usage::wallet::period_key(now),
        })),
    )
    .await?;
    Ok(Json(InitResultDto {
        accounts_initialized,
        credits_granted,
    }))
}

#[derive(Serialize)]
struct ModelRateDto {
    model_key: String,
    rate_version: i64,
    input_credits_per_1k: i64,
    output_credits_per_1k: i64,
    cached_input_credits_per_1k: i64,
}

async fn list_model_rates(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<Vec<ModelRateDto>>, ApiError> {
    require_admin(&user)?;
    let rows: Vec<(String, i64, i64, i64, i64)> = sqlx::query_as(
        "SELECT model_key, rate_version, input_credits_per_1k, output_credits_per_1k,
                cached_input_credits_per_1k
         FROM model_rates r
         WHERE rate_version = (SELECT MAX(rate_version) FROM model_rates WHERE model_key = r.model_key)
         ORDER BY model_key",
    )
    .fetch_all(&state.db)
    .await
    .map_err(|_| ApiError::internal())?;
    Ok(Json(
        rows.into_iter()
            .map(
                |(model_key, rate_version, input, output, cached)| ModelRateDto {
                    model_key,
                    rate_version,
                    input_credits_per_1k: input,
                    output_credits_per_1k: output,
                    cached_input_credits_per_1k: cached,
                },
            )
            .collect(),
    ))
}

#[derive(Deserialize)]
struct ModelRateReq {
    model_key: String,
    input_credits_per_1k: i64,
    output_credits_per_1k: i64,
    #[serde(default)]
    cached_input_credits_per_1k: i64,
}

async fn publish_model_rate(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(body): Json<ModelRateReq>,
) -> Result<Json<ModelRateDto>, ApiError> {
    require_admin(&user)?;
    let key = body.model_key.trim();
    if key.is_empty() {
        return Err(ApiError::bad_request("model_key is required"));
    }
    if body.input_credits_per_1k < 0
        || body.output_credits_per_1k < 0
        || body.cached_input_credits_per_1k < 0
    {
        return Err(ApiError::bad_request("rates cannot be negative"));
    }
    let card = crate::usage::accounting::publish_rate(
        &state.db,
        key,
        body.input_credits_per_1k,
        body.output_credits_per_1k,
        body.cached_input_credits_per_1k,
    )
    .await
    .map_err(|_| ApiError::internal())?;
    audit::log(
        &state.db,
        user.id,
        "credit.rate_published",
        None,
        Some(&serde_json::json!({
            "model_key": card.model_key,
            "rate_version": card.rate_version,
            "input": card.input_per_1k,
            "output": card.output_per_1k,
        })),
    )
    .await?;
    Ok(Json(ModelRateDto {
        model_key: card.model_key,
        rate_version: card.rate_version,
        input_credits_per_1k: card.input_per_1k,
        output_credits_per_1k: card.output_per_1k,
        cached_input_credits_per_1k: card.cached_input_per_1k,
    }))
}

#[derive(Serialize)]
struct BalanceDto {
    user_id: i64,
    weekly_override: Option<i64>,
    five_hour_override: Option<i64>,
    weekly_images_override: Option<i64>,
    #[serde(flatten)]
    summary: crate::usage::wallet::WalletSummary,
}

async fn get_balance(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    AuthUser(user): AuthUser,
) -> Result<Json<BalanceDto>, ApiError> {
    require_admin(&user)?;
    let now = crate::auth::now_unix();
    let (weekly_override, five_hour_override, weekly_images_override): (Option<i64>,Option<i64>,Option<i64>) =
        sqlx::query_as("SELECT a.weekly_amount, a.five_hour_amount, a.weekly_images FROM users u LEFT JOIN credit_allowances a ON a.user_id=u.id WHERE u.id=?")
        .bind(id).fetch_optional(&state.db).await.map_err(|_| ApiError::internal())?
        .ok_or_else(|| ApiError::not_found("user"))?;
    let summary = crate::usage::wallet::summary(&state.db, id, now)
        .await
        .map_err(|_| ApiError::internal())?;
    Ok(Json(BalanceDto {
        user_id: id,
        weekly_override,
        five_hour_override,
        weekly_images_override,
        summary,
    }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AllowanceReq {
    weekly_amount: Option<i64>,
    five_hour_amount: Option<i64>,
    weekly_images: Option<i64>,
    #[serde(default = "default_true")]
    enabled: bool,
}

fn default_true() -> bool {
    true
}

async fn set_user_allowance(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    AuthUser(user): AuthUser,
    Json(body): Json<AllowanceReq>,
) -> Result<StatusCode, ApiError> {
    require_admin(&user)?;
    if [
        body.weekly_amount,
        body.five_hour_amount,
        body.weekly_images,
    ]
    .into_iter()
    .flatten()
    .any(|v| v < 0)
    {
        return Err(ApiError::bad_request("allowance cannot be negative"));
    }
    let role: String = sqlx::query_scalar("SELECT role FROM users WHERE id=?")
        .bind(id)
        .fetch_optional(&state.db)
        .await
        .map_err(|_| ApiError::internal())?
        .ok_or_else(|| ApiError::not_found("user"))?;
    if role == "guest" {
        return Err(ApiError::bad_request(
            "Guest trials do not have recurring allowances",
        ));
    }
    crate::usage::wallet::set_account_limits(
        &state.db,
        id,
        body.weekly_amount,
        body.enabled,
        body.five_hour_amount,
        body.weekly_images,
    )
    .await
    .map_err(|_| ApiError::internal())?;
    audit::log(
        &state.db,
        user.id,
        "credit.allowance_set",
        Some(id),
        Some(&serde_json::json!({
            "weekly_amount": body.weekly_amount,
            "five_hour_amount": body.five_hour_amount,
            "weekly_images": body.weekly_images,
            "enabled": body.enabled,
        })),
    )
    .await?;
    Ok(StatusCode::OK)
}

#[derive(Deserialize)]
struct GrantReq {
    amount: i64,
    /// Optional absolute expiration (unix seconds).
    expires_at: Option<i64>,
    note: Option<String>,
}

async fn grant_credit(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    AuthUser(user): AuthUser,
    Json(body): Json<GrantReq>,
) -> Result<StatusCode, ApiError> {
    require_admin(&user)?;
    if body.amount <= 0 {
        return Err(ApiError::bad_request("amount must be positive"));
    }
    if let Some(exp) = body.expires_at {
        if exp <= crate::auth::now_unix() {
            return Err(ApiError::bad_request("expiration must be in the future"));
        }
    }
    crate::usage::wallet::add_credit(
        &state.db,
        id,
        body.amount,
        crate::usage::wallet::source::ADMIN_GRANT,
        body.expires_at,
        None,
        body.note.as_deref(),
        None,
    )
    .await
    .map_err(|_| ApiError::internal())?;
    audit::log(
        &state.db,
        user.id,
        "credit.granted",
        Some(id),
        Some(&serde_json::json!({
            "amount": body.amount,
            "expires_at": body.expires_at,
        })),
    )
    .await?;
    Ok(StatusCode::OK)
}

#[derive(Deserialize)]
struct AdjustReq {
    /// Signed adjustment: positive adds credit, negative removes it.
    amount: i64,
    note: Option<String>,
}

async fn adjust_credit(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    AuthUser(user): AuthUser,
    Json(body): Json<AdjustReq>,
) -> Result<StatusCode, ApiError> {
    require_admin(&user)?;
    if body.amount == 0 {
        return Err(ApiError::bad_request("amount cannot be zero"));
    }
    if body.amount > 0 {
        crate::usage::wallet::add_credit(
            &state.db,
            id,
            body.amount,
            crate::usage::wallet::source::ADJUSTMENT,
            None,
            None,
            body.note.as_deref(),
            None,
        )
        .await
        .map_err(|_| ApiError::internal())?;
    } else {
        // Negative adjustment: revoke from the earliest-expiring lots.
        let lots = crate::usage::wallet::active_grants(&state.db, id)
            .await
            .map_err(|_| ApiError::internal())?;
        let mut need = -body.amount;
        for lot in lots {
            if need == 0 {
                break;
            }
            let take = lot.remaining.min(need);
            crate::usage::wallet::revoke_lot(&state.db, id, lot.id, Some(take), None)
                .await
                .map_err(|_| ApiError::internal())?;
            need -= take;
        }
        if need > 0 {
            return Err(ApiError::bad_request(
                "adjustment exceeds the user's available credit",
            ));
        }
    }
    audit::log(
        &state.db,
        user.id,
        "credit.adjusted",
        Some(id),
        Some(&serde_json::json!({ "amount": body.amount })),
    )
    .await?;
    Ok(StatusCode::OK)
}

async fn revoke_grant(
    State(state): State<AppState>,
    Path((id, lot_id)): Path<(i64, i64)>,
    AuthUser(user): AuthUser,
) -> Result<StatusCode, ApiError> {
    require_admin(&user)?;
    let removed = crate::usage::wallet::revoke_lot(&state.db, id, lot_id, None, None)
        .await
        .map_err(|_| ApiError::internal())?;
    audit::log(
        &state.db,
        user.id,
        "credit.revoked",
        Some(id),
        Some(&serde_json::json!({ "lot_id": lot_id, "removed": removed })),
    )
    .await?;
    Ok(StatusCode::OK)
}

async fn user_usage_records(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    AuthUser(user): AuthUser,
) -> Result<Json<Vec<crate::usage::accounting::UsageRecord>>, ApiError> {
    require_admin(&user)?;
    Ok(Json(
        crate::usage::wallet::recent_usage(&state.db, id, 200)
            .await
            .map_err(|_| ApiError::internal())?,
    ))
}

async fn user_ledger(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    AuthUser(user): AuthUser,
) -> Result<Json<Vec<crate::usage::wallet::LedgerEntry>>, ApiError> {
    require_admin(&user)?;
    Ok(Json(
        crate::usage::wallet::ledger(&state.db, id, 200)
            .await
            .map_err(|_| ApiError::internal())?,
    ))
}

async fn list_overages(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<Vec<crate::usage::wallet::OverageRow>>, ApiError> {
    require_admin(&user)?;
    Ok(Json(
        crate::usage::wallet::open_overages(&state.db, 200)
            .await
            .map_err(|_| ApiError::internal())?,
    ))
}

// ---------------------------------------------------------------------------
// Embedding model settings (Admin → Embedding settings)
// ---------------------------------------------------------------------------
/// The admin-facing embedding config DTO. The API key is never sent back; the
/// UI shows `key_configured` and a masked field instead.
#[derive(serde::Serialize, serde::Deserialize)]
struct EmbeddingConfigDto {
    enabled: bool,
    endpoint: String,
    model: String,
    /// True when a key is stored (the key itself is never serialized out).
    key_configured: bool,
    chunk_size: usize,
    chunk_overlap: usize,
}

impl From<crate::embedding::EmbeddingConfig> for EmbeddingConfigDto {
    fn from(c: crate::embedding::EmbeddingConfig) -> Self {
        EmbeddingConfigDto {
            enabled: c.enabled,
            endpoint: c.endpoint,
            model: c.model,
            key_configured: c.key_configured,
            chunk_size: c.chunk_size,
            chunk_overlap: c.chunk_overlap,
        }
    }
}

async fn get_embedding_config(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<EmbeddingConfigDto>, ApiError> {
    require_admin(&user)?;
    let cfg = crate::embedding::load_config(&state.db, &state.config).await;
    Ok(Json(cfg.into()))
}

#[derive(serde::Deserialize)]
struct SetEmbeddingConfigReq {
    enabled: bool,
    endpoint: String,
    model: String,
    /// The API key (optional). Empty string = clear the key; absent = keep.
    #[serde(default)]
    api_key: Option<String>,
    #[serde(default = "crate::embedding::default_chunk_size")]
    chunk_size: usize,
    #[serde(default = "crate::embedding::default_chunk_overlap")]
    chunk_overlap: usize,
}

async fn set_embedding_config(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(body): Json<SetEmbeddingConfigReq>,
) -> Result<Json<EmbeddingConfigDto>, ApiError> {
    require_admin(&user)?;
    let cfg = crate::embedding::load_config(&state.db, &state.config).await;
    let updated = crate::embedding::EmbeddingConfig {
        enabled: body.enabled,
        endpoint: body.endpoint,
        model: body.model,
        encrypted_key: cfg.encrypted_key,
        key_configured: cfg.key_configured,
        chunk_size: body.chunk_size,
        chunk_overlap: body.chunk_overlap,
    };
    let key = body.api_key.unwrap_or_default();
    // The UI sends an empty string when the admin did not type a new key.
    let new_key: Option<String> = if key.trim().is_empty() {
        None
    } else {
        Some(key)
    };
    let saved = crate::embedding::save_config(&state.db, &state.config, updated, new_key)
        .await
        .map_err(ApiError::bad_request)?;
    audit::log(
        &state.db,
        user.id,
        "embedding.config_changed",
        None,
        Some(&serde_json::json!({
            "enabled": saved.enabled,
            "endpoint": saved.endpoint,
            "model": saved.model,
            "chunk_size": saved.chunk_size,
            "chunk_overlap": saved.chunk_overlap,
        })),
    )
    .await
    .ok();
    Ok(Json(saved.into()))
}

/// Test the configured embedding endpoint with a tiny input, so the admin can
/// validate the key/endpoint/model combo before enabling it.
async fn test_embedding_connection(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<serde_json::Value>, ApiError> {
    require_admin(&user)?;
    let cfg = crate::embedding::load_config(&state.db, &state.config).await;
    if !cfg.is_ready() {
        return Err(ApiError::bad_request(
            "embedding is not configured (enable it and set endpoint/model/key)",
        ));
    }
    let Some(key) = crate::embedding::decrypt_key(&state.config, &cfg) else {
        return Err(ApiError::bad_request("embedding API key is not available"));
    };
    let http = crate::embedding::http_client();
    let input = vec!["test".to_string()];
    let started = std::time::Instant::now();
    let vectors = crate::embedding::embed_texts(&http, &cfg.base_url(), &cfg.model, &key, &input)
        .await
        .map_err(ApiError::bad_request)?;
    let dim = vectors.first().map(|v| v.len()).unwrap_or(0);
    Ok(Json(serde_json::json!({
        "ok": true,
        "dimensions": dim,
        "latency_ms": started.elapsed().as_millis() as u64,
    })))
}

/// Delete every embedding chunk (privacy/data reset).
async fn clear_embedding_chunks(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<StatusCode, ApiError> {
    require_admin(&user)?;
    crate::embedding::purge_all(&state.db).await.map_err(|e| {
        ApiError::new(
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            e,
        )
    })?;
    audit::log(&state.db, user.id, "embedding.chunks_cleared", None, None)
        .await
        .ok();
    Ok(StatusCode::NO_CONTENT)
}
