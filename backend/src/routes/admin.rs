//! Admin routes. Every handler enforces `role == 'admin'` via `AdminUser`.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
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
            get(user_models).post(grant_model_post),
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
        .route(
            "/api/admin/auto",
            get(get_auto_config).patch(set_auto_config),
        )
        // web search credit budgets (admin-tunable; no restart needed)
        .route(
            "/api/admin/web-search",
            get(get_web_search_config).patch(set_web_search_config),
        )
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
    let svc = AdminService::new(state.db);
    svc.set_tool_enabled(user.id, &tool_id, body.enabled)
        .await?;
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
    Ok(Json(
        rows.iter()
            .map(crate::providers::endpoints::to_dto)
            .collect(),
    ))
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
    crate::providers::endpoints::disable(&state.db, &name)
        .await
        .map_err(ApiError::bad_request)?;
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
