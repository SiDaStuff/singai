//! Health / meta endpoints.

use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::get;
use axum::{Json, Router};
use serde_json::{json, Value};

use crate::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/health/live", get(liveness))
        .route("/health/ready", get(readiness))
        .route("/health", get(readiness))
}

/// Liveness: the process is up.
async fn liveness() -> Json<Value> {
    Json(json!({ "status": "ok" }))
}

/// Readiness: the process is up AND the database is reachable.
async fn readiness(
    State(state): State<AppState>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    match sqlx::query_scalar::<_, i64>("SELECT 1")
        .fetch_one(&state.db)
        .await
    {
        Ok(1) => Ok(Json(json!({ "status": "ok", "db": "ok" }))),
        Ok(_) => Ok(Json(json!({ "status": "ok", "db": "ok" }))),
        Err(e) => {
            tracing::error!(error = %e, "readiness check failed");
            Err((
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "status": "unavailable", "db": "error" })),
            ))
        }
    }
}
