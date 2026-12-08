//! Tool execution routes.
//!
//! `/api/tools/execute` runs a named first-party tool on behalf of the
//! authenticated user, after full server-side validation, permission checks and
//! a per-request turn budget. This is used by the frontend's tool activity UI and
//! is the same code path an in-stream model tool-call would use.

use axum::extract::State;
use axum::routing::post;
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::Value;

use crate::errors::ApiError;
use crate::middleware::VerifiedUser;
use crate::tools::executor::run_tool_call;
use crate::tools::registry::{ToolContext, TurnBudget};
use crate::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/tools/execute", post(execute_tool))
        .route(
            "/api/tools",
            axum::routing::get(list_tools_for_user_or_admin),
        )
}

#[derive(Deserialize)]
struct ExecuteToolReq {
    tool_id: String,
    arguments: Value,
    conversation_id: Option<i64>,
}

/// List tools the caller may use, with their JSON schemas. For regular users this
/// returns only permitted tools. Admins get everything for the dashboard.
async fn list_tools_for_user_or_admin(
    State(state): State<AppState>,
    VerifiedUser(user): VerifiedUser,
) -> Result<Json<Value>, ApiError> {
    let ctx = ToolContext::new(state.db.clone(), state.config.clone(), user.id, 0);
    let schemas = crate::tools::executor::permitted_schemas(&state.tools, &ctx).await;
    Ok(Json(serde_json::json!({
        "tools": schemas.iter().map(|(id, schema)| serde_json::json!({ "id": id, "schema": schema })).collect::<Vec<_>>()
    })))
}

async fn execute_tool(
    State(state): State<AppState>,
    VerifiedUser(user): VerifiedUser,
    Json(body): Json<ExecuteToolReq>,
) -> Result<Json<Value>, ApiError> {
    let conversation_id = body.conversation_id.unwrap_or(0);
    let ctx = ToolContext::new(
        state.db.clone(),
        state.config.clone(),
        user.id,
        conversation_id,
    );
    // Sensible per-request budget (admin-configurable per tool, simplified here).
    let mut budget = TurnBudget::new(5);
    let result = run_tool_call(
        &state.tools,
        &ctx,
        &body.tool_id,
        &body.arguments,
        &mut budget,
    )
    .await
    .map_err(|e| match e.unavailable {
        true => ApiError::forbidden(e.message),
        false => ApiError::new(axum::http::StatusCode::BAD_REQUEST, "tool_error", e.message),
    })?;
    Ok(Json(result))
}
