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
    /// Per-operation request paths for this endpoint (operation → path). Empty
    /// means the built-in defaults apply.
    pub operation_paths: std::collections::HashMap<String, String>,
}

impl ResolvedMediaModel {
    /// The full URL for an operation on this endpoint (override or default).
    pub fn operation_url(&self, op: &str) -> String {
        let path = crate::providers::endpoints::operation_path(&self.operation_paths, op);
        format!("{}{}", self.base_url.trim_end_matches('/'), path)
    }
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

/// Whether a model's `input_modalities` JSON array lists `image`.
fn modalities_include_image(modalities: &str) -> bool {
    serde_json::from_str::<Vec<String>>(modalities)
        .map(|m| m.iter().any(|x| x == "image"))
        .unwrap_or(false)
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

    // The admin override wins only when it resolves to a granted, enabled model.
    // Otherwise fall through to the capability search, so a stale override (e.g.
    // a model that is no longer granted) never blocks a usable model.
    //
    // The override may be an internal `provider/identifier` ref OR a bare
    // model identifier / display name — upstream ids routinely contain slashes
    // themselves (`openai/gpt-oss-120b` on a Groq endpoint), so the whole
    // string is matched against the catalog before any slash-splitting is
    // considered.
    let override_row: Option<(String, String, String, String)> = match configured.as_deref() {
        Some(cfg) => sqlx::query_as(
            "SELECT m.model_identifier, m.provider, m.display_name, COALESCE(m.endpoint_operations,'')
             FROM models m
             WHERE m.enabled = 1
               AND (m.is_default = 1
                    OR EXISTS (SELECT 1 FROM user_model_access u
                               WHERE u.user_id = ? AND u.model_id = m.id))
               AND (m.provider || '/' || m.model_identifier = ?
                    OR m.model_identifier = ?
                    OR m.display_name = ?)
             LIMIT 1",
        )
        .bind(user_id)
        .bind(cfg)
        .bind(cfg)
        .bind(cfg)
        .fetch_optional(db)
        .await
        .map_err(|_| ToolError::failure("database error"))?,
        None => None,
    };

    let row: Option<(String, String, String, String)> = if override_row.is_some() {
        override_row
    } else {
        // Otherwise the first granted+enabled model whose operations include op.
        // The administrator's default model(s) are always eligible (they are
        // available to every account, not only explicitly-granted users).
        let fetched: Vec<(String, String, String, String, String)> = sqlx::query_as(
            "SELECT m.model_identifier, m.provider, m.display_name,
                    COALESCE(m.endpoint_operations,''), COALESCE(m.input_modalities,'')
             FROM models m
             WHERE m.enabled = 1
               AND (m.is_default = 1
                    OR EXISTS (SELECT 1 FROM user_model_access u
                               WHERE u.user_id = ? AND u.model_id = m.id))
             ORDER BY
               CASE WHEN m.endpoint_operations != '' THEN 0 ELSE 1 END,
               m.sort_order
             LIMIT 50",
        )
        .bind(user_id)
        .fetch_all(db)
        .await
        .map_err(|_| ToolError::failure("database error"))?;
        fetched
            .into_iter()
            .find(|(_, _, _, ops, modalities)| {
                let head = ops.as_str();
                // A granted chat model that accepts image input also serves vision.
                let chat_vision = op == "vision"
                    && row_supports_operation(ops, head, "chat")
                    && modalities_include_image(modalities);
                chat_vision
                    || op_names
                        .iter()
                        .any(|n| row_supports_operation(ops, head, n))
            })
            .map(|(ident, provider, display, ops, _)| (ident, provider, display, ops))
    };

    let Some((model_id, provider, display, _ops)) = row else {
        return Err(ToolError::unavailable(format!(
            "No {op} model is available. An administrator must enable a model that \
             supports '{op}' (Models → set its operations) and grant it to this account, \
             or set it as the default model."
        )));
    };

    // Resolve endpoint + key from the admin-managed endpoint row (never exposed).
    let endpoint = crate::providers::endpoints::load_rows(db)
        .await
        .map_err(|_| ToolError::failure("database error"))?
        .into_iter()
        .find(|r| r.provider == provider && r.enabled != 0);
    let (base_url, api_key, operation_paths) = match endpoint {
        Some(row) => {
            let key = match (
                row.encrypted_credentials.as_deref(),
                config.credential_master_key,
            ) {
                (Some(enc), Some(k)) => crate::providers::credentials::decrypt(
                    &crate::providers::credentials::CredentialCipherkey::from_key(k),
                    enc,
                )
                .ok(),
                _ => None,
            };
            let key = key.filter(|k| !k.trim().is_empty()).ok_or_else(|| {
                ToolError::unavailable(format!("The provider ({provider}) has no API key stored."))
            })?;
            (
                row.base_url.unwrap_or_default(),
                key,
                crate::providers::endpoints::parse_operation_paths(row.operation_paths.as_deref()),
            )
        }
        None => {
            return Err(ToolError::unavailable(format!(
                "The provider ({provider}) is not configured."
            )))
        }
    };

    Ok(ResolvedMediaModel {
        model_id,
        provider,
        display_name: display,
        base_url,
        api_key,
        operation_paths,
    })
}

/// Test helper: store an enabled `logfare` endpoint row with an encrypted key so
/// image tools resolve the endpoint from the DB (the production path).
#[cfg(test)]
pub async fn seed_test_endpoint(db: &SqlitePool, base_url: &str, key: &str) {
    let cipher = crate::providers::credentials::CredentialCipherkey::from_key([7u8; 32]);
    let enc = crate::providers::credentials::encrypt(&cipher, key).unwrap();
    sqlx::query(
        "INSERT INTO provider_connections
           (user_id, provider, label, authorization_status, encrypted_credentials,
            base_url, default_model, timeout_seconds, retry_count, enabled, sort_order,
            created_at, updated_at)
         VALUES (1, 'logfare', 'Logfare', 'authorized', ?, ?, 'logfare/auto', 120, 3, 1, 10, 0, 0)
         ON CONFLICT(provider) DO UPDATE SET
           encrypted_credentials = excluded.encrypted_credentials,
           base_url = excluded.base_url,
           enabled = 1",
    )
    .bind(enc)
    .bind(base_url)
    .execute(db)
    .await
    .unwrap();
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
///
/// Each entry carries a `mime` so the client can build a correct data URL. The
/// provider reports the encoded format in `output_format` (e.g. `jpeg`); when it
/// is absent we sniff the base64 magic bytes, then fall back to PNG. Labelling a
/// JPEG payload as `image/png` makes browsers render a blank/broken image, so
/// getting this right matters.
pub fn extract_images(payload: &Value) -> Vec<Value> {
    let declared = payload
        .get("output_format")
        .and_then(Value::as_str)
        .map(str::to_ascii_lowercase);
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
                    img.get("b64_json").and_then(Value::as_str).map(|b64| {
                        let mime = declared
                            .as_deref()
                            .map(mime_for_format)
                            .unwrap_or_else(|| sniff_b64_mime(b64));
                        json!({ "b64_json": b64, "mime": mime })
                    })
                })
        })
        .collect()
}

/// Map a provider `output_format` value to a MIME type.
fn mime_for_format(format: &str) -> &'static str {
    match format {
        "jpeg" | "jpg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        _ => "image/png",
    }
}

/// Best-effort MIME sniff from the first bytes of a base64 image payload.
fn sniff_b64_mime(b64: &str) -> &'static str {
    if b64.starts_with("iVBORw0KGgo") {
        "image/png"
    } else if b64.starts_with("/9j/") {
        "image/jpeg"
    } else if b64.starts_with("UklGR") {
        "image/webp"
    } else if b64.starts_with("R0lGOD") {
        "image/gif"
    } else {
        "image/png"
    }
}

/// Error message from a provider error payload if present.
pub fn provider_error_message(payload: &Value, fallback: &str) -> String {
    payload
        .pointer("/error/message")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| fallback.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_modalities_are_detected() {
        assert!(modalities_include_image(r#"["text","image"]"#));
        assert!(!modalities_include_image(r#"["text"]"#));
        assert!(!modalities_include_image(""));
        assert!(!modalities_include_image("not json"));
    }

    #[test]
    fn extract_images_carries_the_right_mime() {
        // Declared output_format wins.
        let jpeg = json!({
            "output_format": "jpeg",
            "data": [{ "b64_json": "iVBORw0KGgoAAAA" }]
        });
        let imgs = extract_images(&jpeg);
        assert_eq!(imgs[0]["mime"], "image/jpeg");

        // No declared format: sniff from the base64 magic bytes.
        let png = json!({ "data": [{ "b64_json": "iVBORw0KGgoAAAA" }] });
        assert_eq!(extract_images(&png)[0]["mime"], "image/png");
        let snif_jpeg = json!({ "data": [{ "b64_json": "/9j/4AAQSkZJRg" }] });
        assert_eq!(extract_images(&snif_jpeg)[0]["mime"], "image/jpeg");

        // URL images carry no mime (the client fetches them directly).
        let url = json!({ "data": [{ "url": "https://example.invalid/a.png" }] });
        assert!(extract_images(&url)[0].get("mime").is_none());
    }

    #[tokio::test]
    async fn vision_resolves_a_granted_chat_model_with_image_input() {
        let db = crate::database::init("sqlite::memory:").await.unwrap();
        crate::database::run_migrations(&db).await.unwrap();
        let uid = sqlx::query_scalar::<_, i64>(
            "INSERT INTO users (email, password_hash) VALUES ('vis@sing.ai','x') RETURNING id",
        )
        .fetch_one(&db)
        .await
        .unwrap();
        // A plain chat model that accepts image input (no explicit vision op).
        sqlx::query(
            "INSERT INTO models (provider, model_identifier, display_name, enabled, capabilities,
                endpoint_operation, endpoint_operations, input_modalities, output_modalities,
                supports_streaming, supports_tools, is_default, sort_order, created_at, updated_at)
             VALUES ('logfare','kimi-k3.1-pro','Kimi',1,'chat','chat','[\"chat\"]','[\"text\",\"image\"]','[\"text\"]',1,1,0,1,0,0)",
        )
        .execute(&db)
        .await
        .unwrap();
        let mid: i64 =
            sqlx::query_scalar("SELECT id FROM models WHERE model_identifier = 'kimi-k3.1-pro'")
                .fetch_one(&db)
                .await
                .unwrap();
        sqlx::query("INSERT INTO user_model_access (user_id, model_id) VALUES (?, ?)")
            .bind(uid)
            .bind(mid)
            .execute(&db)
            .await
            .unwrap();
        seed_test_endpoint(&db, "https://example.test/v1", "sk-test").await;

        let mut cfg = Config::load();
        cfg.credential_master_key = Some([7u8; 32]);
        let config = std::sync::Arc::new(cfg);

        let resolved = resolve_model_for(&db, &config, uid, "vision", &["vision"]).await;
        let model = resolved.expect("a chat model with image input must serve vision");
        assert_eq!(model.model_id, "kimi-k3.1-pro");
    }
}
