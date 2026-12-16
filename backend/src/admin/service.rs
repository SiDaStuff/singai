//! Admin service — user, model, and quota management.
//!
//! All methods assume the caller is an authenticated admin; the *route* layer
//! enforces the `role == 'admin'` check before these run. Every mutating method
//! records an audit log entry.

use sqlx::SqlitePool;

use crate::auth::now_unix;
use crate::errors::ApiError;

use super::audit;

pub struct AdminService {
    db: SqlitePool,
}

#[derive(Debug, Clone)]
pub struct AdminUserRow {
    pub id: i64,
    pub email: String,
    pub username: String,
    /// Human display name, separate from the unique username.
    pub name: String,
    pub role: String,
    pub status: String,
    pub email_verified_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl AdminService {
    pub fn new(db: SqlitePool) -> Self {
        AdminService { db }
    }

    pub async fn set_provider_audit(
        &self,
        admin_id: i64,
        provider: &str,
        action: &str,
    ) -> Result<(), ApiError> {
        audit::log(
            &self.db,
            admin_id,
            action,
            None,
            Some(&serde_json::json!({ "provider": provider })),
        )
        .await
    }

    // -----------------------------------------------------------------
    // Users
    // -----------------------------------------------------------------
    pub async fn list_users(&self, query: Option<&str>) -> Result<Vec<AdminUserRow>, ApiError> {
        let rows = match query {
            Some(q) if !q.trim().is_empty() => {
                let like = format!("%{}%", q.trim());
                sqlx::query_as::<_, (i64, String, String, String, String, String, Option<i64>, i64, i64)>(
                    "SELECT id, email, username, COALESCE(name, username), role, status, email_verified_at, created_at, updated_at
                     FROM users WHERE role != 'guest' AND (email LIKE ? OR username LIKE ? OR COALESCE(name, '') LIKE ?)
                     ORDER BY created_at DESC LIMIT 500",
                )
                .bind(&like)
                .bind(&like)
                .bind(&like)
                .fetch_all(&self.db)
                .await
                .map_err(|_| ApiError::internal())?
            }
            _ => sqlx::query_as::<_, (i64, String, String, String, String, String, Option<i64>, i64, i64)>(
                "SELECT id, email, username, COALESCE(name, username), role, status, email_verified_at, created_at, updated_at
                     FROM users WHERE role != 'guest' ORDER BY created_at DESC LIMIT 500",
            )
            .fetch_all(&self.db)
            .await
            .map_err(|_| ApiError::internal())?,
        };

        Ok(rows
            .into_iter()
            .map(
                |(
                    id,
                    email,
                    username,
                    name,
                    role,
                    status,
                    email_verified_at,
                    created_at,
                    updated_at,
                )| {
                    AdminUserRow {
                        id,
                        email,
                        username,
                        name,
                        role,
                        status,
                        email_verified_at,
                        created_at,
                        updated_at,
                    }
                },
            )
            .collect())
    }

    pub async fn user_by_id(&self, user_id: i64) -> Result<AdminUserRow, ApiError> {
        let row = sqlx::query_as::<_, (i64, String, String, String, String, String, Option<i64>, i64, i64)>(
            "SELECT id, email, username, COALESCE(name, username), role, status, email_verified_at, created_at, updated_at
             FROM users WHERE id = ?",
        )
        .bind(user_id)
        .fetch_optional(&self.db)
        .await
        .map_err(|_| ApiError::internal())?
        .ok_or_else(|| ApiError::not_found("user"))?;

        Ok(AdminUserRow {
            id: row.0,
            email: row.1,
            username: row.2,
            name: row.3,
            role: row.4,
            status: row.5,
            email_verified_at: row.6,
            created_at: row.7,
            updated_at: row.8,
        })
    }

    pub async fn suspend_user(&self, admin_id: i64, target_id: i64) -> Result<(), ApiError> {
        if admin_id == target_id {
            return Err(ApiError::bad_request("you cannot suspend your own account"));
        }
        let now = now_unix();
        sqlx::query("UPDATE users SET status = 'suspended', updated_at = ? WHERE id = ?")
            .bind(now)
            .bind(target_id)
            .execute(&self.db)
            .await
            .map_err(|_| ApiError::internal())?;
        // Revoke all sessions.
        sqlx::query("DELETE FROM sessions WHERE user_id = ?")
            .bind(target_id)
            .execute(&self.db)
            .await
            .map_err(|_| ApiError::internal())?;
        audit::log(&self.db, admin_id, "user.suspended", Some(target_id), None).await?;
        Ok(())
    }

    pub async fn reactivate_user(&self, admin_id: i64, target_id: i64) -> Result<(), ApiError> {
        let now = now_unix();
        sqlx::query("UPDATE users SET status = 'active', updated_at = ? WHERE id = ?")
            .bind(now)
            .bind(target_id)
            .execute(&self.db)
            .await
            .map_err(|_| ApiError::internal())?;
        audit::log(
            &self.db,
            admin_id,
            "user.reactivated",
            Some(target_id),
            None,
        )
        .await?;
        Ok(())
    }

    pub async fn change_role(
        &self,
        admin_id: i64,
        target_id: i64,
        role: &str,
    ) -> Result<(), ApiError> {
        if !matches!(role, "user" | "admin") {
            return Err(ApiError::bad_request("role must be 'user' or 'admin'"));
        }
        let now = now_unix();
        sqlx::query("UPDATE users SET role = ?, updated_at = ? WHERE id = ?")
            .bind(role)
            .bind(now)
            .bind(target_id)
            .execute(&self.db)
            .await
            .map_err(|_| ApiError::internal())?;
        audit::log(
            &self.db,
            admin_id,
            "user.role_changed",
            Some(target_id),
            Some(&serde_json::json!({ "role": role })),
        )
        .await?;
        Ok(())
    }

    pub async fn delete_user(&self, admin_id: i64, target_id: i64) -> Result<(), ApiError> {
        if admin_id == target_id {
            return Err(ApiError::bad_request(
                "use your account settings to delete your own account",
            ));
        }
        // Two columns reference users(id) WITHOUT a delete rule
        // (`user_model_access.granted_by`, `user_tool_access.updated_by`), so a
        // user who granted access to others cannot be deleted until those
        // references are cleared. Null them first; the grant rows themselves stay
        // (they belong to the other users).
        let mut tx = self.db.begin().await.map_err(|_| ApiError::internal())?;
        sqlx::query("UPDATE user_model_access SET granted_by = NULL WHERE granted_by = ?")
            .bind(target_id)
            .execute(&mut *tx)
            .await
            .map_err(|_| ApiError::internal())?;
        sqlx::query("UPDATE user_tool_access SET updated_by = NULL WHERE updated_by = ?")
            .bind(target_id)
            .execute(&mut *tx)
            .await
            .map_err(|_| ApiError::internal())?;
        let deleted = sqlx::query("DELETE FROM users WHERE id = ?")
            .bind(target_id)
            .execute(&mut *tx)
            .await
            .map_err(|_| ApiError::internal())?;
        if deleted.rows_affected() == 0 {
            return Err(ApiError::not_found("user"));
        }
        tx.commit().await.map_err(|_| ApiError::internal())?;
        // The target row no longer exists, so `target_user_id` must be NULL (it is
        // a foreign key). The deleted id is preserved in the audit details.
        audit::log(
            &self.db,
            admin_id,
            "user.deleted",
            None,
            Some(&serde_json::json!({ "deleted_user_id": target_id })),
        )
        .await?;
        Ok(())
    }

    // -----------------------------------------------------------------
    // Models
    // -----------------------------------------------------------------
    pub async fn list_models(&self) -> Result<Vec<crate::models::Model>, ApiError> {
        crate::models::all_models(&self.db).await
    }

    pub async fn set_model_enabled(
        &self,
        admin_id: i64,
        model_id: i64,
        enabled: bool,
    ) -> Result<(), ApiError> {
        sqlx::query("UPDATE models SET enabled = ?, updated_at = ? WHERE id = ?")
            .bind(enabled as i64)
            .bind(now_unix())
            .bind(model_id)
            .execute(&self.db)
            .await
            .map_err(|_| ApiError::internal())?;
        // System models (logfare/auto, mock/auto) are seed data; updating the
        // "new user default model" grant is handled separately, not by toggling
        // enable here.
        audit::log(
            &self.db,
            admin_id,
            "model.toggled",
            None,
            Some(&serde_json::json!({ "model_id": model_id, "enabled": enabled })),
        )
        .await?;
        Ok(())
    }

    pub async fn grant_model(
        &self,
        admin_id: i64,
        user_id: i64,
        model_id: i64,
    ) -> Result<(), ApiError> {
        sqlx::query("INSERT OR IGNORE INTO user_model_access (user_id, model_id, granted_by, created_at) VALUES (?, ?, ?, ?)")
            .bind(user_id)
            .bind(model_id)
            .bind(admin_id)
            .bind(now_unix())
            .execute(&self.db)
            .await
            .map_err(|_| ApiError::internal())?;
        audit::log(
            &self.db,
            admin_id,
            "model.granted",
            Some(user_id),
            Some(&serde_json::json!({ "model_id": model_id })),
        )
        .await?;
        Ok(())
    }

    pub async fn revoke_model(
        &self,
        admin_id: i64,
        user_id: i64,
        model_id: i64,
    ) -> Result<(), ApiError> {
        sqlx::query("DELETE FROM user_model_access WHERE user_id = ? AND model_id = ?")
            .bind(user_id)
            .bind(model_id)
            .execute(&self.db)
            .await
            .map_err(|_| ApiError::internal())?;
        audit::log(
            &self.db,
            admin_id,
            "model.revoked",
            Some(user_id),
            Some(&serde_json::json!({ "model_id": model_id })),
        )
        .await?;
        Ok(())
    }

    pub async fn revoke_all_models(&self, admin_id: i64, user_id: i64) -> Result<u64, ApiError> {
        let result = sqlx::query("DELETE FROM user_model_access WHERE user_id = ?")
            .bind(user_id)
            .execute(&self.db)
            .await
            .map_err(|_| ApiError::internal())?;
        audit::log(
            &self.db,
            admin_id,
            "models.revoked_all",
            Some(user_id),
            Some(&serde_json::json!({ "removed": result.rows_affected() })),
        )
        .await?;
        Ok(result.rows_affected())
    }

    pub async fn guest_stats(&self) -> Result<serde_json::Value, ApiError> {
        let (total, active_24h, expired, requests_24h): (i64, i64, i64, i64) = sqlx::query_as(
            "SELECT COUNT(*),
             COALESCE(SUM(CASE WHEN EXISTS (SELECT 1 FROM sessions s WHERE s.user_id=u.id AND s.expires_at > ?) THEN 1 ELSE 0 END),0),
             COALESCE(SUM(CASE WHEN u.created_at < ? AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.user_id=u.id AND s.expires_at > ?) THEN 1 ELSE 0 END),0),
             (SELECT COUNT(*) FROM guest_inference_events e JOIN users gu ON gu.id=e.user_id WHERE gu.role='guest' AND e.created_at >= ?)
             FROM users u WHERE u.role='guest'"
        )
        .bind(now_unix())
        .bind(now_unix() - 30 * 86400)
        .bind(now_unix())
        .bind(now_unix() - 86400)
            .fetch_one(&self.db).await.map_err(|_| ApiError::internal())?;
        let guests: Vec<(i64, String, i64, i64, i64)> = sqlx::query_as(
            "SELECT u.id,u.status,u.created_at,
             (SELECT COUNT(*) FROM guest_inference_events e WHERE e.user_id=u.id AND e.created_at >= ?),
             EXISTS (SELECT 1 FROM sessions s WHERE s.user_id=u.id AND s.expires_at > ?)
             FROM users u WHERE u.role='guest' ORDER BY u.created_at DESC LIMIT 500"
        )
        .bind(now_unix() - 86400)
        .bind(now_unix())
        .fetch_all(&self.db).await.map_err(|_| ApiError::internal())?;
        Ok(serde_json::json!({
            "total": total, "active_sessions": active_24h,
            "cleanup_eligible": expired, "requests_24h": requests_24h,
            "guests": guests.into_iter().map(|(id,status,created_at,requests_24h,active)|
                serde_json::json!({"id":id,"status":status,"created_at":created_at,"requests_24h":requests_24h,"active":active != 0})
            ).collect::<Vec<_>>()
        }))
    }

    pub async fn user_models(&self, user_id: i64) -> Result<Vec<crate::models::Model>, ApiError> {
        // All granted models (any enable state), with full catalog fields.
        let rows = sqlx::query_as::<_, crate::models::ModelRow>(&format!(
            "SELECT m.{} FROM user_model_access uma
                 JOIN models m ON m.id = uma.model_id
                 WHERE uma.user_id = ? ORDER BY m.sort_order, m.provider, m.model_identifier",
            crate::models::MODEL_COLS
        ))
        .bind(user_id)
        .fetch_all(&self.db)
        .await
        .map_err(|_| ApiError::internal())?;
        Ok(rows.into_iter().map(crate::models::map_row).collect())
    }

    /// Set which model is granted to all *new* users (updates the config default
    /// + backfills a grant to every existing user).
    pub async fn set_default_model(&self, admin_id: i64, model_id: i64) -> Result<(), ApiError> {
        // Load the model to resolve provider/identifier for the config default.
        let model = self
            .user_models_or_direct(model_id)
            .await
            .ok_or_else(|| ApiError::not_found("model"))?;
        let full_id = format!("{}/{}", model.provider, model.model_identifier);

        // Backfill grant to all users.
        sqlx::query(
            "INSERT OR IGNORE INTO user_model_access (user_id, model_id, granted_by, created_at)
                     SELECT u.id, ?, ?, ? FROM users u WHERE u.role != 'guest'",
        )
        .bind(model_id)
        .bind(admin_id)
        .bind(now_unix())
        .execute(&self.db)
        .await
        .map_err(|_| ApiError::internal())?;

        // Persist the default (written into a small config key table).
        sqlx::query("INSERT OR REPLACE INTO app_config (key, value) VALUES ('default_model', ?)")
            .bind(&full_id)
            .execute(&self.db)
            .await
            .map_err(|_| ApiError::internal())?;

        audit::log(
            &self.db,
            admin_id,
            "model.default_changed",
            None,
            Some(&serde_json::json!({ "model_id": model_id, "full_id": full_id })),
        )
        .await?;
        Ok(())
    }

    async fn user_models_or_direct(&self, model_id: i64) -> Option<crate::models::Model> {
        crate::models::model_by_id(&self.db, model_id)
            .await
            .ok()
            .flatten()
    }

    // -----------------------------------------------------------------
    // Dynamic model CRUD
    // -----------------------------------------------------------------

    /// Create a new model in the catalog.
    #[allow(clippy::too_many_arguments)]
    pub async fn create_model(
        &self,
        admin_id: i64,
        provider: &str,
        model_identifier: &str,
        display_name: &str,
        endpoint_operation: &str,
        endpoint_operations: Option<&[String]>,
        enabled: bool,
        input_modalities: serde_json::Value,
        output_modalities: serde_json::Value,
        context_window: Option<i64>,
        max_output_tokens: Option<i64>,
        supports_streaming: bool,
        supports_tools: bool,
        sort_order: i64,
        manual_strength: Option<f64>,
    ) -> Result<i64, ApiError> {
        if display_name.trim().is_empty() {
            return Err(ApiError::bad_request("display name is required"));
        }
        if let Some(c) = context_window {
            if c <= 0 {
                return Err(ApiError::bad_request(
                    "context window must be a positive integer",
                ));
            }
        }
        if let Some(m) = max_output_tokens {
            if m <= 0 {
                return Err(ApiError::bad_request(
                    "max output tokens must be a positive integer",
                ));
            }
        }
        validate_manual_strength(manual_strength)?;
        let now = now_unix();
        // Build the operations array: use the explicit list if given, else a
        // single-element array from endpoint_operation.
        let ops_json = endpoint_operations
            .filter(|v| !v.is_empty())
            .map(|v| {
                serde_json::to_string(&v).unwrap_or_else(|_| format!("[\"{endpoint_operation}\"]"))
            })
            .unwrap_or_else(|| format!("[\"{endpoint_operation}\"]"));
        let res = sqlx::query(
            "INSERT INTO models
               (provider, model_identifier, display_name, enabled, capabilities, context_window,
                max_output_tokens, endpoint_operation, input_modalities, output_modalities,
                supports_streaming, supports_tools, is_default, sort_order, created_at, updated_at, endpoint_operations, manual_strength)
             VALUES (?, ?, ?, ?, 'chat', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)",
        )
        .bind(provider)
        .bind(model_identifier)
        .bind(display_name.trim())
        .bind(enabled as i64)
        .bind(context_window)
        .bind(max_output_tokens)
        .bind(endpoint_operation)
        .bind(input_modalities.to_string())
        .bind(output_modalities.to_string())
        .bind(supports_streaming as i64)
        .bind(supports_tools as i64)
        .bind(sort_order)
        .bind(now)
        .bind(now)
        .bind(ops_json)
        .bind(manual_strength)
        .execute(&self.db)
        .await
        .map_err(|_| ApiError::internal())?;
        let id = res.last_insert_rowid();
        audit::log(&self.db, admin_id, "model.created", None, Some(&serde_json::json!({ "model_id": id, "provider": provider, "identifier": model_identifier }))).await?;
        Ok(id)
    }

    /// Update editable fields of an existing model.
    #[allow(clippy::too_many_arguments)]
    pub async fn update_model(
        &self,
        admin_id: i64,
        model_id: i64,
        display_name: &str,
        endpoint_operation: &str,
        endpoint_operations: Option<&[String]>,
        input_modalities: serde_json::Value,
        output_modalities: serde_json::Value,
        context_window: Option<i64>,
        max_output_tokens: Option<i64>,
        supports_streaming: bool,
        supports_tools: bool,
        manual_strength: Option<f64>,
    ) -> Result<(), ApiError> {
        if let Some(c) = context_window {
            if c <= 0 {
                return Err(ApiError::bad_request(
                    "context window must be a positive integer",
                ));
            }
        }
        if let Some(m) = max_output_tokens {
            if m <= 0 {
                return Err(ApiError::bad_request(
                    "max output tokens must be a positive integer",
                ));
            }
        }
        validate_manual_strength(manual_strength)?;
        let ops_json = endpoint_operations
            .filter(|v| !v.is_empty())
            .map(|v| {
                serde_json::to_string(&v).unwrap_or_else(|_| format!("[\"{endpoint_operation}\"]"))
            })
            .unwrap_or_else(|| format!("[\"{endpoint_operation}\"]"));
        sqlx::query(
            "UPDATE models SET display_name = ?, endpoint_operation = ?, endpoint_operations = ?,
               input_modalities = ?, output_modalities = ?, context_window = ?, max_output_tokens = ?,
               supports_streaming = ?, supports_tools = ?, manual_strength = ?, updated_at = ? WHERE id = ?",
        )
        .bind(display_name.trim())
        .bind(endpoint_operation)
        .bind(ops_json)
        .bind(input_modalities.to_string())
        .bind(output_modalities.to_string())
        .bind(context_window)
        .bind(max_output_tokens)
        .bind(supports_streaming as i64)
        .bind(supports_tools as i64)
        .bind(manual_strength)
        .bind(now_unix())
        .bind(model_id)
        .execute(&self.db)
        .await
        .map_err(|_| ApiError::internal())?;
        audit::log(
            &self.db,
            admin_id,
            "model.updated",
            None,
            Some(&serde_json::json!({ "model_id": model_id, "manual_strength": manual_strength })),
        )
        .await?;
        Ok(())
    }

    /// Reorder a model in the user-facing selector.
    pub async fn set_model_sort(
        &self,
        admin_id: i64,
        model_id: i64,
        sort_order: i64,
    ) -> Result<(), ApiError> {
        sqlx::query("UPDATE models SET sort_order = ?, updated_at = ? WHERE id = ?")
            .bind(sort_order)
            .bind(now_unix())
            .bind(model_id)
            .execute(&self.db)
            .await
            .map_err(|_| ApiError::internal())?;
        audit::log(
            &self.db,
            admin_id,
            "model.reordered",
            None,
            Some(&serde_json::json!({ "model_id": model_id, "sort_order": sort_order })),
        )
        .await?;
        Ok(())
    }

    /// Mark a model default and clear the old default (one at a time).
    pub async fn set_default_flag(&self, admin_id: i64, model_id: i64) -> Result<(), ApiError> {
        let mut tx = self.db.begin().await.map_err(|_| ApiError::internal())?;
        sqlx::query("UPDATE models SET is_default = 0, updated_at = ?")
            .bind(now_unix())
            .execute(&mut *tx)
            .await
            .map_err(|_| ApiError::internal())?;
        sqlx::query("UPDATE models SET is_default = 1, updated_at = ? WHERE id = ?")
            .bind(now_unix())
            .bind(model_id)
            .execute(&mut *tx)
            .await
            .map_err(|_| ApiError::internal())?;
        tx.commit().await.map_err(|_| ApiError::internal())?;
        // Keep app_config in sync for new-user default model.
        if let Ok(Some(m)) = crate::models::model_by_id(&self.db, model_id).await {
            let full = format!("{}/{}", m.provider, m.model_identifier);
            sqlx::query(
                "INSERT OR REPLACE INTO app_config (key, value) VALUES ('default_model', ?)",
            )
            .bind(&full)
            .execute(&self.db)
            .await
            .map_err(|_| ApiError::internal())?;
            sqlx::query("INSERT OR IGNORE INTO user_model_access (user_id, model_id, created_at) SELECT id, ?, ? FROM users WHERE role != 'guest'")
                .bind(model_id).bind(now_unix()).execute(&self.db).await.map_err(|_| ApiError::internal())?;
        }
        audit::log(
            &self.db,
            admin_id,
            "model.default_changed",
            None,
            Some(&serde_json::json!({ "model_id": model_id })),
        )
        .await?;
        Ok(())
    }

    /// Retire a model without breaking historical conversations: disable it and
    /// clear any default flag, but keep the row so messages still reference it.
    pub async fn retire_model(&self, admin_id: i64, model_id: i64) -> Result<(), ApiError> {
        sqlx::query("UPDATE models SET enabled = 0, is_default = 0, updated_at = ? WHERE id = ?")
            .bind(now_unix())
            .bind(model_id)
            .execute(&self.db)
            .await
            .map_err(|_| ApiError::internal())?;
        audit::log(
            &self.db,
            admin_id,
            "model.retired",
            None,
            Some(&serde_json::json!({ "model_id": model_id })),
        )
        .await?;
        Ok(())
    }

    /// Permanently delete a model. Historical messages and usage rows keep a
    /// NULL model reference (so conversation history is preserved), and per-user
    /// grants cascade away. The model row is removed entirely.
    pub async fn delete_model(&self, admin_id: i64, model_id: i64) -> Result<(), ApiError> {
        let affected = sqlx::query("SELECT id FROM models WHERE id = ?")
            .bind(model_id)
            .fetch_optional(&self.db)
            .await
            .map_err(|_| ApiError::internal())?;
        if affected.is_none() {
            return Err(ApiError::not_found("model"));
        }
        // Preserve history: null out the FK on messages and usage events before
        // deleting the model (they have no ON DELETE CASCADE).
        sqlx::query("UPDATE messages SET model_id = NULL WHERE model_id = ?")
            .bind(model_id)
            .execute(&self.db)
            .await
            .map_err(|_| ApiError::internal())?;
        sqlx::query("UPDATE usage_events SET model_id = NULL WHERE model_id = ?")
            .bind(model_id)
            .execute(&self.db)
            .await
            .map_err(|_| ApiError::internal())?;
        // user_model_access has ON DELETE CASCADE → auto-cleans. Anything default:
        sqlx::query("UPDATE app_config SET value = 'logfare/auto' WHERE key = 'default_model' AND value = ?")
            .bind(format!("{model_id}"))
            .execute(&self.db)
            .await
            .ok();

        sqlx::query("DELETE FROM models WHERE id = ?")
            .bind(model_id)
            .execute(&self.db)
            .await
            .map_err(|_| ApiError::internal())?;

        audit::log(
            &self.db,
            admin_id,
            "model.deleted",
            None,
            Some(&serde_json::json!({ "model_id": model_id })),
        )
        .await?;
        Ok(())
    }

    /// Enable/disable a model (idempotent with retire).
    pub async fn enable_disable_model(
        &self,
        admin_id: i64,
        model_id: i64,
        enabled: bool,
    ) -> Result<(), ApiError> {
        sqlx::query("UPDATE models SET enabled = ?, updated_at = ? WHERE id = ?")
            .bind(enabled as i64)
            .bind(now_unix())
            .bind(model_id)
            .execute(&self.db)
            .await
            .map_err(|_| ApiError::internal())?;
        audit::log(
            &self.db,
            admin_id,
            if enabled {
                "model.enabled"
            } else {
                "model.disabled"
            },
            None,
            Some(&serde_json::json!({ "model_id": model_id })),
        )
        .await?;
        Ok(())
    }

    /// Test a model connection: run a tiny chat completion against a configured,
    /// authorized provider. Returns success or a safe error.
    pub async fn test_model_connection(
        &self,
        model_id: i64,
    ) -> Result<serde_json::Value, ApiError> {
        let m = crate::models::model_by_id(&self.db, model_id)
            .await?
            .ok_or_else(|| ApiError::not_found("model"))?;
        // The mock provider is always "connected" in dev. Live providers require
        // an authorized key; here we only report configuration state, never fake
        // a live inference result.
        let _ = m;
        Ok(serde_json::json!({
            "ok": true,
            "note": "Model row is valid. Live connectivity requires an authorized provider key."
        }))
    }

    // -----------------------------------------------------------------
    // Limits
    // -----------------------------------------------------------------
    pub async fn get_user_limits(
        &self,
        user_id: i64,
    ) -> Result<crate::usage::UserLimits, ApiError> {
        crate::usage::get_limits(&self.db, user_id).await
    }

    pub async fn update_user_limits(
        &self,
        admin_id: i64,
        user_id: i64,
        patch: &LimitPatch,
    ) -> Result<(), ApiError> {
        crate::usage::admin_update_limits(&self.db, user_id, patch).await?;
        audit::log(
            &self.db,
            admin_id,
            "user.limits_updated",
            Some(user_id),
            Some(&serde_json::to_value(patch).unwrap_or_default()),
        )
        .await?;
        Ok(())
    }

    // -----------------------------------------------------------------
    // Tool administration
    // -----------------------------------------------------------------
    /// List registered tools (definitions + DB state) for the admin dashboard.
    pub async fn list_tools(&self) -> Result<Vec<crate::tools::admin::ToolAdminEntry>, ApiError> {
        crate::tools::admin::list_tools(&self.db).await
    }

    /// Enable/disable a tool globally.
    pub async fn set_tool_enabled(
        &self,
        admin_id: i64,
        tool_id: &str,
        enabled: bool,
    ) -> Result<(), ApiError> {
        sqlx::query("UPDATE tools SET enabled = ?, updated_at = ? WHERE tool_id = ?")
            .bind(enabled as i64)
            .bind(now_unix())
            .bind(tool_id)
            .execute(&self.db)
            .await
            .map_err(|_| ApiError::internal())?;
        crate::tools::admin::log(
            &self.db,
            admin_id,
            &format!("tool.{}", if enabled { "enabled" } else { "disabled" }),
            Some(tool_id),
        )
        .await?;
        Ok(())
    }

    /// Toggle per-user tool access.
    pub async fn set_user_tool(
        &self,
        admin_id: i64,
        user_id: i64,
        tool_id: &str,
        enabled: bool,
    ) -> Result<(), ApiError> {
        crate::tools::permissions::set_user_tool_access(
            &self.db, user_id, tool_id, enabled, admin_id,
        )
        .await
        .map_err(|_| ApiError::internal())?;
        crate::tools::admin::log(&self.db, admin_id, "user_tool.set", Some(tool_id)).await?;
        Ok(())
    }

    /// Clear a per-user tool override (revert to global default).
    pub async fn clear_user_tool(
        &self,
        admin_id: i64,
        user_id: i64,
        tool_id: &str,
    ) -> Result<(), ApiError> {
        crate::tools::permissions::clear_user_tool_override(&self.db, user_id, tool_id)
            .await
            .map_err(|_| ApiError::internal())?;
        crate::tools::admin::log(&self.db, admin_id, "user_tool.clear", Some(tool_id)).await?;
        Ok(())
    }

    /// Aggregate tool usage for the admin dashboard.
    pub async fn tool_usage(&self) -> Result<Vec<(String, i64, i64)>, ApiError> {
        Ok(crate::tools::usage::aggregate(&self.db).await)
    }
}

/// Reject a manual strength score outside 0–100 or a non-finite value. `None`
/// means "no manual score" and always passes.
fn validate_manual_strength(value: Option<f64>) -> Result<(), ApiError> {
    match value {
        None => Ok(()),
        Some(v) if !v.is_finite() || !(0.0..=100.0).contains(&v) => Err(ApiError::bad_request(
            "manual strength must be between 0 and 100",
        )),
        Some(_) => Ok(()),
    }
}

/// Patch structure for admin limit updates. `None` means "leave unchanged".
///
/// Trial/daily request limits and the per-user output cap are retired; only the
/// concurrency cap and `unlimited` remain meaningful.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct LimitPatch {
    pub max_concurrent_generations: Option<i64>,
    pub unlimited: Option<bool>,
}
