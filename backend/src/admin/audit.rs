//! Audit logging for administrative actions.
//!
//! Every sensitive admin mutation records a row in `admin_audit_logs`. This is
//! separate from request tracing and is durable (survives log rotation).

use sqlx::SqlitePool;

use crate::auth::now_unix;
use crate::errors::ApiError;

pub async fn log(
    db: &SqlitePool,
    admin_user_id: i64,
    action: &str,
    target_user_id: Option<i64>,
    details: Option<&serde_json::Value>,
) -> Result<(), ApiError> {
    let details_str = details.map(|d| d.to_string());
    sqlx::query(
        "INSERT INTO admin_audit_logs (admin_user_id, action, target_user_id, details, created_at)
         VALUES (?, ?, ?, ?, ?)",
    )
    .bind(admin_user_id)
    .bind(action)
    .bind(target_user_id)
    .bind(details_str)
    .bind(now_unix())
    .execute(db)
    .await
    .map_err(|_| ApiError::internal())?;
    Ok(())
}
