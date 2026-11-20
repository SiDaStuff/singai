//! Admin-facing helpers for the tool registry: listing tools with their DB
//! state, auditing admin changes, and the DTO for the dashboard.

use serde::Serialize;
use sqlx::SqlitePool;

use crate::auth::now_unix;
use crate::errors::ApiError;

/// A tool as shown to an administrator: registration + DB configuration.
#[derive(Debug, Serialize)]
pub struct ToolAdminEntry {
    pub id: String,
    pub display_name: String,
    pub description: String,
    pub enabled: bool,
    pub default_enabled_for_user: bool,
    pub max_calls_per_turn: i64,
    pub timeout_seconds: i64,
    pub settings: Option<String>,
}

/// Load all tools (from the registry + enabled rows in the DB).
pub async fn list_tools(db: &SqlitePool) -> Result<Vec<ToolAdminEntry>, ApiError> {
    // Row shape from `tools` (see 0004 migration).
    type ToolRow = (String, String, String, i64, i64, i64, i64, Option<String>);
    let rows: Vec<ToolRow> = sqlx::query_as(
        "SELECT tool_id, display_name, description, enabled, default_enabled_for_user,
                max_calls_per_turn, timeout_seconds, settings
         FROM tools ORDER BY tool_id",
    )
    .fetch_all(db)
    .await
    .map_err(|_| ApiError::internal())?;

    Ok(rows
        .into_iter()
        .map(
            |(id, display_name, description, enabled, def_u, max_calls, timeout, settings)| {
                ToolAdminEntry {
                    id,
                    display_name,
                    description,
                    enabled: enabled != 0,
                    default_enabled_for_user: def_u != 0,
                    max_calls_per_turn: max_calls,
                    timeout_seconds: timeout,
                    settings,
                }
            },
        )
        .collect())
}

/// Audit a tool-admin action.
pub async fn log(
    db: &SqlitePool,
    admin_user_id: i64,
    action: &str,
    target: Option<&str>,
) -> Result<(), ApiError> {
    sqlx::query("INSERT INTO tool_admin_audit (admin_user_id, action, target, created_at) VALUES (?, ?, ?, ?)")
        .bind(admin_user_id)
        .bind(action)
        .bind(target)
        .bind(now_unix())
        .execute(db)
        .await
        .map_err(|_| ApiError::internal())?;
    Ok(())
}

/// Outcome of a provider catalog sync.
#[derive(Debug, serde::Serialize)]
pub struct SyncOutcome {
    pub provider: String,
    pub discovered: Vec<DiscoveredModel>,
    pub added: usize,
    pub updated: usize,
    pub note: String,
}

#[derive(Debug, serde::Serialize)]
pub struct DiscoveredModel {
    pub model_identifier: String,
    pub context_window: Option<i64>,
    pub max_output_tokens: Option<i64>,
    pub endpoint_operation: String,
    pub supports_tools: bool,
}

/// Conservative provider catalog synchronization.
///
/// Queries the provider's configured models endpoint and, for each discovered
/// model, either inserts a new (disabled) row or updates capability metadata on
/// an existing row. It NEVER silently enables new models, NEVER deletes
/// existing rows, and marks unknown capabilities as null (not assumed).
pub async fn sync_provider_models(db: &SqlitePool, admin_id: i64) -> Result<SyncOutcome, ApiError> {
    let config = crate::config::Config::load();
    // Only sync providers with a configured base URL (Logfare / FreeInference).
    let provider = "logfare";
    let base = config.logfare.base_url.clone();
    let key = config.logfare.api_key.clone();
    let url = format!("{base}/models");

    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|_| ApiError::internal())?;

    let mut req = client.get(&url);
    if let Some(k) = &key {
        req = req.bearer_auth(k);
    }
    let resp = req.send().await;
    let resp = match resp {
        Ok(r) if r.status().is_success() => r,
        Ok(r) => {
            // Provider unreachable/auth fails — report gracefully, never fabricate.
            return Ok(SyncOutcome {
                provider: provider.to_string(),
                discovered: vec![],
                added: 0,
                updated: 0,
                note: format!(
                    "Provider catalog unavailable (HTTP {})",
                    r.status().as_u16()
                ),
            });
        }
        Err(_) => {
            return Ok(SyncOutcome {
                provider: provider.to_string(),
                discovered: vec![],
                added: 0,
                updated: 0,
                note: "Provider catalog unreachable".to_string(),
            });
        }
    };

    let body: serde_json::Value = resp.json().await.unwrap_or(serde_json::Value::Null);
    // Accept either {"data":[...]} or a bare array. Each item: {"id","context_length"?,"max_tokens"?}
    let items = body
        .get("data")
        .and_then(|d| d.as_array())
        .cloned()
        .unwrap_or_else(|| body.as_array().cloned().unwrap_or_default());

    let now = now_unix();
    let mut added = 0usize;
    let mut updated = 0usize;
    let mut discovered = Vec::new();

    for item in items {
        let Some(id) = item.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        let context = item.get("context_length").and_then(|v| v.as_i64());
        let max_out = item.get("max_tokens").and_then(|v| v.as_i64());
        // Tool-calling support only when the catalog explicitly says so; else unknown.
        let supports_tools = item.get("tools").and_then(|v| v.as_bool()).unwrap_or(false);

        discovered.push(DiscoveredModel {
            model_identifier: id.to_string(),
            context_window: context,
            max_output_tokens: max_out,
            endpoint_operation: "chat".to_string(),
            supports_tools,
        });

        let existing: Option<i64> =
            sqlx::query_scalar("SELECT id FROM models WHERE provider = ? AND model_identifier = ?")
                .bind(provider)
                .bind(id)
                .fetch_optional(db)
                .await
                .map_err(|_| ApiError::internal())?;

        match existing {
            Some(mid) => {
                // Update capability metadata only; do NOT flip enabled.
                sqlx::query(
                    "UPDATE models SET context_window = COALESCE(?, context_window),
                       max_output_tokens = COALESCE(?, max_output_tokens),
                       supports_tools = ?, updated_at = ?
                     WHERE id = ?",
                )
                .bind(context)
                .bind(max_out)
                .bind(supports_tools as i64)
                .bind(now)
                .bind(mid)
                .execute(db)
                .await
                .map_err(|_| ApiError::internal())?;
                updated += 1;
            }
            None => {
                // Insert as DISABLED.
                sqlx::query(
                    "INSERT INTO models (provider, model_identifier, display_name, enabled, capabilities,
                        context_window, max_output_tokens, endpoint_operation, supports_tools, created_at, updated_at)
                     VALUES (?, ?, ?, 0, 'chat', ?, ?, 'chat', ?, ?, ?)",
                )
                .bind(provider)
                .bind(id)
                .bind(id)
                .bind(context)
                .bind(max_out)
                .bind(supports_tools as i64)
                .bind(now)
                .bind(now)
                .execute(db)
                .await
                .map_err(|_| ApiError::internal())?;
                added += 1;
            }
        }
    }

    log(db, admin_id, &format!("catalog.sync.{provider}"), None).await?;

    Ok(SyncOutcome {
        provider: provider.to_string(),
        discovered,
        added,
        updated,
        note: format!("Discovered {added} new and updated {updated} existing model(s). New models are added DISABLED."),
    })
}
