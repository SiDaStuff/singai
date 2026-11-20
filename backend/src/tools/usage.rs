//! Tool usage accounting.
//!
//! Records a row per tool call and aggregates per-user/per-tool totals so
//! administrators can review tool usage and enforce credit/rate limits.

use sqlx::SqlitePool;

use crate::auth::now_unix;

/// Insert a starting ("running") tool usage row.
pub async fn start(db: &SqlitePool, user_id: i64, tool_id: &str) {
    let _ = sqlx::query(
        "INSERT INTO tool_usage (user_id, tool_id, status, started_at) VALUES (?, ?, 'running', ?)",
    )
    .bind(user_id)
    .bind(tool_id)
    .bind(now_unix())
    .execute(db)
    .await;
}

/// Mark the most recent running row for (user, tool) as finished.
pub async fn finish(
    db: &SqlitePool,
    user_id: i64,
    tool_id: &str,
    status: &str,
    error: Option<&str>,
) {
    let _ = sqlx::query(
        "UPDATE tool_usage SET status = ?, error = ?, finished_at = ?
         WHERE id = (
            SELECT id FROM tool_usage
            WHERE user_id = ? AND tool_id = ? AND status = 'running'
            ORDER BY id DESC LIMIT 1
         )",
    )
    .bind(status)
    .bind(error)
    .bind(now_unix())
    .bind(user_id)
    .bind(tool_id)
    .execute(db)
    .await;
}

/// Per-user calls for a tool since `since` (seconds epoch) — used for credit/rate limits.
pub async fn user_calls_since(db: &SqlitePool, user_id: i64, tool_id: &str, since: i64) -> i64 {
    sqlx::query_scalar(
        "SELECT COUNT(*) FROM tool_usage
         WHERE user_id = ? AND tool_id = ? AND started_at >= ? AND status = 'completed'",
    )
    .bind(user_id)
    .bind(tool_id)
    .bind(since)
    .fetch_one(db)
    .await
    .unwrap_or(0)
}

/// Aggregate tool usage for the admin dashboard.
pub async fn aggregate(db: &SqlitePool) -> Vec<(String, i64, i64)> {
    // (tool_id, completed, failed)
    sqlx::query_as(
        "SELECT tool_id,
                SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
                SUM(CASE WHEN status IN ('failed','cancelled') THEN 1 ELSE 0 END) AS failed
         FROM tool_usage GROUP BY tool_id ORDER BY tool_id",
    )
    .fetch_all(db)
    .await
    .unwrap_or_default()
}
