//! Admin analytics: aggregate counts for the dashboard.

use sqlx::SqlitePool;

use crate::auth::now_unix;
use crate::errors::ApiError;

#[derive(Debug, Clone, serde::Serialize)]
pub struct DashboardStats {
    pub total_users: i64,
    pub active_users_30d: i64,
    pub total_requests: i64,
    pub failed_requests: i64,
    pub requests_per_model: Vec<(String, i64)>,
    pub requests_per_provider: Vec<(String, i64)>,
    pub total_input_tokens: i64,
    pub total_output_tokens: i64,
    pub recent_activity: Vec<(String, String, i64)>, // user_email, action/status, created_at
}

/// Compute an aggregate snapshot. `now_days` is the current unix day boundary for
/// the "active within 30 days" window.
pub async fn dashboard_stats(db: &SqlitePool) -> Result<DashboardStats, ApiError> {
    let now = now_unix();
    let thirty_days_ago = now - 30 * 86400;

    let total_users: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users")
        .fetch_one(db)
        .await
        .map_err(|_| ApiError::internal())?;

    // Active within 30 days = has a usage_event or session activity recently.
    let active_users_30d: i64 = sqlx::query_scalar(
        "SELECT COUNT(DISTINCT ue.user_id) FROM usage_events ue WHERE ue.created_at >= ?",
    )
    .bind(thirty_days_ago)
    .fetch_one(db)
    .await
    .map_err(|_| ApiError::internal())?;

    let total_requests: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM usage_events")
        .fetch_one(db)
        .await
        .map_err(|_| ApiError::internal())?;

    let failed_requests: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM usage_events WHERE request_status IN ('failed','cancelled')",
    )
    .fetch_one(db)
    .await
    .map_err(|_| ApiError::internal())?;

    let requests_per_model: Vec<(String, i64)> = sqlx::query_as(
        "SELECT COALESCE(m.display_name, 'unknown'), COUNT(*)
         FROM usage_events ue LEFT JOIN models m ON m.id = ue.model_id
         GROUP BY m.display_name ORDER BY COUNT(*) DESC",
    )
    .fetch_all(db)
    .await
    .map_err(|_| ApiError::internal())?;

    let requests_per_provider: Vec<(String, i64)> = sqlx::query_as(
        "SELECT COALESCE(provider, 'unknown'), COUNT(*) FROM usage_events
         GROUP BY provider ORDER BY COUNT(*) DESC",
    )
    .fetch_all(db)
    .await
    .map_err(|_| ApiError::internal())?;

    let (total_input_tokens, total_output_tokens): (Option<i64>, Option<i64>) =
        sqlx::query_as("SELECT SUM(input_tokens), SUM(output_tokens) FROM usage_events")
            .fetch_one(db)
            .await
            .map_err(|_| ApiError::internal())?;

    let recent_activity: Vec<(String, String, i64)> = sqlx::query_as(
        "SELECT u.email, ue.request_status, ue.created_at
         FROM usage_events ue JOIN users u ON u.id = ue.user_id
         ORDER BY ue.created_at DESC LIMIT 20",
    )
    .fetch_all(db)
    .await
    .map_err(|_| ApiError::internal())?;

    Ok(DashboardStats {
        total_users,
        active_users_30d,
        total_requests,
        failed_requests,
        requests_per_model,
        requests_per_provider,
        total_input_tokens: total_input_tokens.unwrap_or(0),
        total_output_tokens: total_output_tokens.unwrap_or(0),
        recent_activity,
    })
}
