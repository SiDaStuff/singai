//! Shared helpers for the image-operation tools (generate / edit / variation /
//! inspect). Centralizes model-by-operation resolution (capability-aware), the
//! provider HTTP client, and response image extraction, so each image tool stays
//! small and consistent. Never persists image bytes — everything is held in RAM
//! for the current turn only.

use serde_json::{json, Value};
use sqlx::SqlitePool;

use crate::config::Config;
use crate::tools::errors::ToolError;

/// A resolved image-capable model ready to call the provider.
pub struct ResolvedMediaModel {
    /// The model id/value sent in the provider request body.
    pub model_id: String,
    pub provider: String,
    pub display_name: String,
    pub base_url: String,
    pub api_key: String,
}

/// Whether a model row's `endpoint_operations` JSON (or head `endpoint_operation`)
/// includes `op`. Mirrors `Model::supports_operation` for tools reading raw rows.
fn row_supports_operation(operations: &str, head_op: &str, op: &str) -> bool {
    if operations.trim().is_empty() {
        return head_op == op;
    }
    serde_json::from_str::<Vec<String>>(operations)
        .map(|ops| ops.iter().any(|x| x == op))
        .unwrap_or_else(|_| head_op == op)
}

/// Resolve a granted+enabled model for the given operation, preferring the
/// admin-configured override (`app_config.<op>_model` = "provider/identifier") if
/// set and usable. `op` is the canonical operation name (text_to_image,
/// image_to_image, image_variation, vision). No model match → `unavailable`.
pub async fn resolve_model_for(
    db: &SqlitePool,
    config: &std::sync::Arc<Config>,
    user_id: i64,
    op: &str,
    op_names: &[&str], // aliases accepted for this operation
) -> Result<ResolvedMediaModel, ToolError> {
    // Prefer the admin override for this op if present.
    let cfg_key = match op {
        "text_to_image" => Some("image_generation_model"),
        "image_to_image" => Some("image_editing_model"),
        "vision" => Some("vision_model"),
        _ => None,
    };
    let configured: Option<String> = match cfg_key {
        Some(k) => sqlx::query_scalar("SELECT value FROM app_config WHERE key = ?")
            .bind(k)
            .fetch_optional(db)
            .await
            .ok()
            .flatten(),
        None => None,
    };

    let row: Option<(String, String, String, String)> = if let Some(cfg) = configured {
        if let Some((provider, ident)) = cfg.split_once('/') {
            sqlx::query_as(
                "SELECT m.model_identifier, m.provider, m.display_name, COALESCE(m.endpoint_operations,'')
                 FROM models m
                 JOIN user_model_access u ON u.model_id = m.id
                 WHERE m.provider = ? AND m.model_identifier = ? AND m.enabled = 1 AND u.user_id = ?
                 LIMIT 1",
            )
            .bind(provider)
            .bind(ident)
            .bind(user_id)
            .fetch_optional(db)
            .await
            .map_err(|_| ToolError::failure("database error"))?
        } else {
            None
        }
    } else {
        // Otherwise the first granted+enabled model whose operations include op.
        let fetched: Vec<(String, String, String, String)> = sqlx::query_as(
            "SELECT m.model_identifier, m.provider, m.display_name, COALESCE(m.endpoint_operations,'')
             FROM models m
             JOIN user_model_access u ON u.model_id = m.id
             WHERE m.enabled = 1 AND u.user_id = ?
             ORDER BY
               CASE WHEN m.endpoint_operations != '' THEN 0 ELSE 1 END,
               m.sort_order
             LIMIT 50",
        )
        .bind(user_id)
        .fetch_all(db)
        .await
        .map_err(|_| ToolError::failure("database error"))?;
        fetched.into_iter().find(|(_, _, _, ops)| {
            let head = ops.as_str();
            op_names
                .iter()
                .any(|n| row_supports_operation(ops, head, n))
        })
    };

    let Some((model_id, provider, display, _ops)) = row else {
        return Err(ToolError::unavailable(format!(
            "No {op} model is configured/granted for you. Ask an administrator to enable a compatible one."
        )));
    };

    // Resolve provider endpoint + key (server-side only; never exposed).
    let (base_url, api_key) = match provider.as_str() {
        "logfare" => {
            let c = &config.logfare;
            if c.api_key.is_none() || c.api_key.as_deref() == Some("") {
                return Err(ToolError::unavailable(
                    "The provider (logfare) has no API key configured.",
                ));
            }
            (c.base_url.clone(), c.api_key.clone().unwrap())
        }
        other => {
            return Err(ToolError::unavailable(format!(
                "Provider '{other}' is not supported for image operations yet."
            )))
        }
    };

    Ok(ResolvedMediaModel {
        model_id,
        provider,
        display_name: display,
        base_url,
        api_key,
    })
}

/// Build a short-lived HTTP client with sane timeouts for an image call.
pub fn media_client() -> Result<reqwest::Client, ToolError> {
    reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(15))
        .timeout(std::time::Duration::from_secs(170))
        .build()
        .map_err(|_| ToolError::failure("could not build http client"))
}

/// Extract generated image refs (url or b64_json) from a provider response `data`.
pub fn extract_images(payload: &Value) -> Vec<Value> {
    payload
        .get("data")
        .and_then(|d| d.as_array())
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .flat_map(|img| {
            img.get("url")
                .and_then(Value::as_str)
                .map(|u| json!({ "url": u }))
                .or_else(|| {
                    img.get("b64_json")
                        .and_then(Value::as_str)
                        .map(|b64| json!({ "b64_json": b64 }))
                })
        })
        .collect()
}

/// Error message from a provider error payload if present.
pub fn provider_error_message(payload: &Value, fallback: &str) -> String {
    payload
        .pointer("/error/message")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| fallback.to_string())
}
