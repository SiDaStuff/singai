//! Personal memory tool — save, search, edit, delete and review a user's
//! memories. Strictly scoped to the authenticated user.

use serde_json::{json, Value};

use super::params;
use crate::auth::now_unix;
use crate::tools::errors::ToolError;
use crate::tools::registry::{ToolContext, ToolExecution, ToolRegistry};

pub fn register(reg: &mut ToolRegistry) {
    let p = vec![
        params::string(
            "operation",
            "save | search | get | delete | list | edit",
            true,
        ),
        params::string(
            "key",
            "memory key (optional, for save/edit/delete/get)",
            false,
        ),
        params::string("value", "value to save (for save/edit)", false),
        params::string("query", "search text (for search)", false),
    ];
    reg.register(ToolExecution {
        id: "personal_memory",
        display_name: "Personal memory",
        description: "Persist or recall this user's durable facts and preferences. Use save (key + value) when asked to remember, search (query) or get (key) before relying on a saved fact, edit (key + value) to correct an existing memory, list to review, and delete (key) to forget. Do not claim a save or recall without a successful result; do not store credentials or transient task details, projects, file names, deliverables or summaries of this chat.",
        params: p,
        timeout: std::time::Duration::from_secs(10),
        run: |ctx: &ToolContext, args: Value| {
            let db = ctx.db.clone();
            let user_id = ctx.user_id;
            Box::pin(async move {
                let op = args["operation"].as_str().unwrap_or("");
                match op {
                    "save" => {
                        let key = req_string(&args, "key")?;
                        let value = req_string(&args, "value")?;
                        insert(&db, user_id, &key, &value).await?;
                        Ok(json!({ "saved": key }))
                    }
                    "get" => {
                        let key = req_string(&args, "key")?;
                        let row: Option<(String,)> =
                            sqlx::query_as("SELECT value FROM personal_memory WHERE user_id = ? AND key = ?")
                                .bind(user_id).bind(&key).fetch_optional(&db).await
                                .map_err(|_| ToolError::failure("database error"))?;
                        match row {
                            Some((v,)) => Ok(json!({ "key": key, "value": v })),
                            None => Ok(json!({ "found": false })),
                        }
                    }
                    "search" => {
                        let q = args["query"].as_str().unwrap_or_default();
                        let rows: Vec<(String, String)> = sqlx::query_as(
                            "SELECT key, value FROM personal_memory
                             WHERE user_id = ? AND (key LIKE ? OR value LIKE ?) ORDER BY key LIMIT 20",
                        )
                        .bind(user_id)
                        .bind(format!("%{q}%"))
                        .bind(format!("%{q}%"))
                        .fetch_all(&db)
                        .await
                        .map_err(|_| ToolError::failure("database error"))?;
                        Ok(json!({ "results": rows.into_iter().map(|(k, v)| json!({"key": k, "value": v})).collect::<Vec<_>>() }))
                    }
                    "list" => {
                        let rows: Vec<(String,)> = sqlx::query_as("SELECT key FROM personal_memory WHERE user_id = ? ORDER BY key")
                            .bind(user_id).fetch_all(&db).await
                            .map_err(|_| ToolError::failure("database error"))?;
                        Ok(json!({ "keys": rows.into_iter().map(|(k,)| k).collect::<Vec<_>>() }))
                    }
                    "delete" => {
                        let key = req_string(&args, "key")?;
                        sqlx::query("DELETE FROM personal_memory WHERE user_id = ? AND key = ?")
                            .bind(user_id).bind(&key).execute(&db).await
                            .map_err(|_| ToolError::failure("database error"))?;
                        Ok(json!({ "deleted": key }))
                    }
                    "edit" => {
                        let key = req_string(&args, "key")?;
                        let value = req_string(&args, "value")?;
                        sqlx::query("UPDATE personal_memory SET value = ?, updated_at = ? WHERE user_id = ? AND key = ?")
                            .bind(&value).bind(now_unix()).bind(user_id).bind(&key).execute(&db).await
                            .map_err(|_| ToolError::failure("database error"))?;
                        Ok(json!({ "edited": key }))
                    }
                    _ => Err(ToolError::validation("unknown operation")),
                }
            })
        },
    });
}

async fn insert(
    db: &sqlx::SqlitePool,
    user_id: i64,
    key: &str,
    value: &str,
) -> Result<(), ToolError> {
    sqlx::query(
        "INSERT INTO personal_memory (user_id, key, value, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    )
    .bind(user_id)
    .bind(key)
    .bind(value)
    .bind(now_unix())
    .bind(now_unix())
    .execute(db)
    .await
    .map_err(|_| ToolError::failure("database error"))?;
    Ok(())
}

fn req_string(args: &Value, name: &str) -> Result<String, ToolError> {
    args.get(name)
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ToolError::validation(format!("missing required argument '{name}'")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::sqlite::SqlitePoolOptions;

    async fn db() -> sqlx::SqlitePool {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::raw_sql(
            "CREATE TABLE personal_memory (id INTEGER PRIMARY KEY, user_id INTEGER, key TEXT,
             value TEXT, note TEXT, created_at INTEGER, updated_at INTEGER, UNIQUE(user_id, key));",
        )
        .execute(&pool)
        .await
        .unwrap();
        pool
    }

    #[tokio::test]
    async fn memory_is_scoped_to_user() {
        let db = db().await;
        insert(&db, 1, "lang", "Rust").await.unwrap();
        insert(&db, 2, "lang", "Python").await.unwrap();
        let r: Option<(String,)> =
            sqlx::query_as("SELECT value FROM personal_memory WHERE user_id = 1 AND key = 'lang'")
                .fetch_optional(&db)
                .await
                .unwrap();
        assert_eq!(r.unwrap().0, "Rust");
        // User 2 cannot see user 1's memory.
        let r: Option<(String,)> =
            sqlx::query_as("SELECT value FROM personal_memory WHERE user_id = 2 AND key = 'lang'")
                .fetch_optional(&db)
                .await
                .unwrap();
        assert_eq!(r.unwrap().0, "Python");
    }
}
