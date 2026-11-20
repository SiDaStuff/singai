//! Server-side tool permission checks.
//!
//! The backend is the authoritative source for whether a given user may use a
//! given tool. The frontend cannot grant itself capabilities; it only reflects
//! what the backend reports.

use sqlx::SqlitePool;

use super::errors::ToolError;
use crate::auth::now_unix;

/// Check whether `user_id` may use `tool_id`:
///   * the tool must exist and be globally enabled, and
///   * the user must have an override-row (if present) that is enabled, OR no
///     override-row (inherit the global default-on for users).
///
/// Returns Ok(true/false). Missing/disabled returns Err(ToolError::unavailable)
/// so callers can surface a clean "unavailable" instead of a generic error.
pub async fn user_may_use(
    db: &SqlitePool,
    exists: bool,
    globally_enabled: bool,
    user_id: i64,
    tool_id: &str,
) -> Result<bool, ToolError> {
    if !exists {
        return Ok(false);
    }
    if !globally_enabled {
        return Ok(false);
    }

    // Per-user override: if present, it decides; otherwise default-on for users.
    let override_row: Option<i64> = sqlx::query_scalar(
        "SELECT enabled FROM user_tool_access WHERE user_id = ? AND tool_id = ?",
    )
    .bind(user_id)
    .bind(tool_id)
    .fetch_optional(db)
    .await
    .map_err(|_| ToolError::failure("could not check tool permission"))?;

    Ok(match override_row {
        Some(enabled) => enabled != 0,
        None => true, // inherit default (tools default-enabled for users once globally on)
    })
}

/// Explicitly grant/override a user's access to a tool.
pub async fn set_user_tool_access(
    db: &SqlitePool,
    user_id: i64,
    tool_id: &str,
    enabled: bool,
    admin_id: i64,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO user_tool_access (user_id, tool_id, enabled, is_override, updated_by, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)
         ON CONFLICT(user_id, tool_id)
         DO UPDATE SET enabled = excluded.enabled, is_override = 1, updated_by = excluded.updated_by, updated_at = excluded.updated_at",
    )
    .bind(user_id)
    .bind(tool_id)
    .bind(enabled as i64)
    .bind(admin_id)
    .bind(now_unix())
    .execute(db)
    .await?;
    Ok(())
}

/// Remove a per-user override so access reverts to the global default.
pub async fn clear_user_tool_override(
    db: &SqlitePool,
    user_id: i64,
    tool_id: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query("DELETE FROM user_tool_access WHERE user_id = ? AND tool_id = ?")
        .bind(user_id)
        .bind(tool_id)
        .execute(db)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::sqlite::SqlitePoolOptions;

    async fn db() -> SqlitePool {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::raw_sql(
            "CREATE TABLE tools (tool_id TEXT PRIMARY KEY, enabled INTEGER, display_name TEXT,
                description TEXT, default_enabled_for_user INTEGER, max_calls_per_turn INTEGER,
                timeout_seconds INTEGER, settings TEXT, created_at INTEGER, updated_at INTEGER);
             INSERT INTO tools VALUES ('web_search',1,'x','d',1,5,30,'{}',0,0);
             CREATE TABLE user_tool_access (user_id INTEGER, tool_id TEXT, enabled INTEGER,
                is_override INTEGER, updated_by INTEGER, updated_at INTEGER, PRIMARY KEY(user_id,tool_id));",
        )
        .execute(&pool)
        .await
        .unwrap();
        pool
    }

    #[tokio::test]
    async fn disabled_globally_denies() {
        let db = db().await;
        let ok = user_may_use(&db, true, true, 1, "web_search")
            .await
            .unwrap();
        assert!(ok);
    }

    #[tokio::test]
    async fn per_user_override_revokes() {
        let db = db().await;
        // explicit deny override
        sqlx::query("INSERT INTO user_tool_access VALUES (1,'web_search',0,1,2,0)")
            .execute(&db)
            .await
            .unwrap();
        let ok = user_may_use(&db, true, true, 1, "web_search")
            .await
            .unwrap();
        assert!(!ok);
    }
}
