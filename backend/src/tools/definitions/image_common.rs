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
    // The admin override is an EXPLICIT administrator choice of which model serves
    // this operation, so it applies APP-WIDE — every account gets image gen via the
    // admin's chosen model, WITHOUT requiring a per-user grant. (Previously this
    // required `is_default OR granted`, so an account with no grant got "no model
    // available" even though the admin had configured the image model.)
    let override_row: Option<(String, String, String, String)> = match configured.as_deref() {
        Some(cfg) => sqlx::query_as(
            "SELECT m.model_identifier, m.provider, m.display_name, COALESCE(m.endpoint_operations,'')
             FROM models m
             WHERE m.enabled = 1
               AND (m.provider || '/' || m.model_identifier = ?
                    OR m.model_identifier = ?
                    OR m.display_name = ?)
             LIMIT 1",
        )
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
                               WHERE u.user_id = ? AND u.model_id = m.id)
                    OR EXISTS (SELECT 1 FROM auto_models am WHERE am.model_id = m.id))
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
pub async fn seed_test_endpoint(db: &SqlitePool, base_url: &str, key: &str) -> [u8; 32] {
    let master_key = rand::Rng::gen(&mut rand::rngs::OsRng);
    let cipher = crate::providers::credentials::CredentialCipherkey::from_key(master_key);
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
    master_key
}

/// Build a short-lived HTTP client with sane timeouts for an image call.
pub fn media_client() -> Result<reqwest::Client, ToolError> {
    reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(15))
        .timeout(std::time::Duration::from_secs(170))
        .build()
        .map_err(|_| ToolError::failure("could not build http client"))
}

pub enum ImageOperation {
    Generate,
    Edit,
    Variation,
}

/// Reserve capacity before sending any provider request. Settle the number of
/// images actually returned by the tool, including partial batches. A failed
/// response or failed inline download releases the entire reservation.
pub async fn request_images(
    db: &SqlitePool,
    user_id: i64,
    model: &ResolvedMediaModel,
    operation: ImageOperation,
    count: u32,
    with_body: impl FnOnce(reqwest::RequestBuilder) -> reqwest::RequestBuilder,
) -> Result<Vec<Value>, ToolError> {
    let (name, endpoint, label) = match operation {
        ImageOperation::Generate => ("generate", "text_to_image", "Image generation"),
        ImageOperation::Edit => ("edit", "image_to_image", "Image edit"),
        ImageOperation::Variation => ("variation", "image_variation", "Image variation"),
    };
    let client = media_client()?;
    let request = with_body(
        client
            .post(model.operation_url(endpoint))
            .bearer_auth(&model.api_key),
    );
    let hold = crate::usage::images::ImageHold::reserve(db, user_id, name, count).await?;
    let result = async {
        let resp = request
            .send()
            .await
            .map_err(|_| ToolError::unavailable("Image provider is unavailable."))?;
        let status = resp.status();
        let raw = resp
            .text()
            .await
            .map_err(|_| ToolError::failure("Could not read the image provider response."))?;
        let payload = serde_json::from_str(&raw).unwrap_or(Value::Null);
        if !status.is_success() {
            return Err(image_provider_http_error(label, status, &payload, &raw));
        }
        if payload.is_null() {
            return Err(ToolError::failure(
                "Image provider returned an invalid JSON response.",
            ));
        }
        tracing::debug!(
            has_url = payload.pointer("/data/0/url").is_some(),
            has_b64 = payload.pointer("/data/0/b64_json").is_some(),
            output_format = payload
                .get("output_format")
                .and_then(|v| v.as_str())
                .unwrap_or("-"),
            "image provider response shape"
        );

        let mut images = extract_images_with_base(&payload, Some(&model.base_url));
        images.truncate(count as usize);
        if images.is_empty() {
            return Err(ToolError::failure("Image provider returned no images."));
        }
        inline_image_urls(&client, images, &model.api_key, &model.base_url).await
    }
    .await;
    hold.finish(result.as_ref().map_or(0, Vec::len)).await?;
    result
}

/// Extract generated image refs (url or b64_json) from a provider response `data`.
///
/// Each entry carries a `mime` so the client can build a correct data URL. The
/// provider reports the encoded format in `output_format` (e.g. `jpeg`); when it
/// is absent we sniff the base64 magic bytes, then fall back to PNG. Labelling a
/// JPEG payload as `image/png` makes browsers render a blank/broken image, so
/// getting this right matters.
pub fn extract_images(payload: &Value) -> Vec<Value> {
    extract_images_with_base(payload, None)
}

/// Like [`extract_images`] but resolves a relative `url` against `base_url` so a
/// provider that returns `/files/abc.png` yields an absolute URL the browser can
/// actually fetch (a relative URL in `<img src>` would not load).
pub fn extract_images_with_base(payload: &Value, base_url: Option<&str>) -> Vec<Value> {
    let declared = payload
        .get("output_format")
        .and_then(Value::as_str)
        .map(str::to_ascii_lowercase);
    payload
        .get("data")
        .and_then(|d| d.as_array())
        .into_iter()
        .flatten()
        .filter_map(|img| {
            // Prefer inline `b64_json` when present: providers often return BOTH a
            // `url` and `b64_json`, and the URL may require auth the browser (and
            // sometimes even the endpoint key) cannot supply. Only fall back to a
            // URL when no inline data was provided.
            img.get("b64_json")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|b64| !b64.is_empty())
                .map(|b64| {
                    let mime = declared
                        .as_deref()
                        .map(mime_for_format)
                        .unwrap_or_else(|| sniff_b64_mime(b64));
                    json!({ "b64_json": b64, "mime": mime })
                })
                .or_else(|| {
                    img.get("url")
                        .and_then(Value::as_str)
                        .filter(|url| !url.trim().is_empty())
                        .map(|u| json!({ "url": absolutize(u, base_url) }))
                })
        })
        .collect()
}

/// Resolve a relative URL against the endpoint base (origin), leaving absolute
/// URLs (http/https/data:) untouched.
fn absolutize(url: &str, base_url: Option<&str>) -> String {
    if url.starts_with("http://") || url.starts_with("https://") || url.starts_with("data:") {
        return url.to_string();
    }
    let Some(base) = base_url else {
        return url.to_string();
    };
    // Strip the base's path down to its scheme + host so a leading-slash path
    // resolves to the provider origin, not under `/v1`.
    let origin = match base.split_once("://") {
        Some((scheme, rest)) => {
            let host = rest.split('/').next().unwrap_or(rest);
            format!("{scheme}://{host}")
        }
        None => base.trim_end_matches('/').to_string(),
    };
    if let Some(stripped) = url.strip_prefix('/') {
        format!("{origin}/{stripped}")
    } else {
        format!("{origin}/{url}")
    }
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

/// A parsed-and-vetted image URL: whether it may be fetched, and whether the
/// provider's Bearer key may be attached.
struct ImageUrlPolicy {
    fetch: bool,
    attach_key: bool,
}

/// Decide how to treat a provider-returned image URL.
///
/// Security:
///   * Only `http`/`https` are fetchable (no `file:`/`gopher:`/etc.).
///   * Loopback / link-local / private-range literal hosts are refused (SSRF
///     guard against e.g. the cloud metadata endpoint `169.254.169.254`).
///   * The endpoint's Bearer key is attached ONLY when the URL host matches the
///     provider base host — otherwise a prompt-injected "image url" could exfiltrate
///     the API key to an attacker-controlled server.
fn classify_image_url(url: &str, base_url: &str) -> ImageUrlPolicy {
    let Ok(parsed) = url::Url::parse(url) else {
        return ImageUrlPolicy {
            fetch: false,
            attach_key: false,
        };
    };
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return ImageUrlPolicy {
            fetch: false,
            attach_key: false,
        };
    }
    let Some(host) = parsed.host_str() else {
        return ImageUrlPolicy {
            fetch: false,
            attach_key: false,
        };
    };
    // Refuse literal private/loopback/link-local hosts. Loopback is permitted only
    // in test builds so the inline-download tests can drive a mock server on
    // 127.0.0.1; in production it is refused (SSRF guard against the metadata
    // endpoint and internal services).
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        let loopback = ip.is_loopback();
        let private = match ip {
            std::net::IpAddr::V4(v4) => {
                v4.is_private() || v4.is_link_local() || v4.is_unspecified()
            }
            std::net::IpAddr::V6(v6) => v6.is_unspecified(),
        };
        let refuse = private || (loopback && !cfg!(test));
        if refuse {
            return ImageUrlPolicy {
                fetch: false,
                attach_key: false,
            };
        }
    }
    if host.eq_ignore_ascii_case("localhost") {
        return ImageUrlPolicy {
            fetch: false,
            attach_key: false,
        };
    }
    // Only send the credential to the provider that issued it.
    let base_host = url::Url::parse(base_url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_ascii_lowercase()));
    let attach_key = base_host.as_deref() == Some(&host.to_ascii_lowercase());
    ImageUrlPolicy {
        fetch: true,
        attach_key,
    }
}

/// Download every URL-based image in `images` and convert it to an inline
/// `b64_json` + `mime` entry, so the client always receives SELF-CONTAINED
/// images. This is required because providers commonly return image URLs that
/// require the endpoint's `Bearer` key — the browser's `<img src>` cannot send
/// that key, so a raw URL "generates but never loads". Images already carrying
/// `b64_json` pass through unchanged; a failed download surfaces as a tool
/// failure rather than silently rendering a broken image.
pub async fn inline_image_urls(
    client: &reqwest::Client,
    images: Vec<Value>,
    api_key: &str,
    base_url: &str,
) -> Result<Vec<Value>, ToolError> {
    use base64::Engine as _;
    const MAX_IMAGE_BYTES: usize = 64 * 1024 * 1024;
    let mut out = Vec::with_capacity(images.len());
    for img in images {
        if let Some(url) = img.get("url").and_then(Value::as_str) {
            // A provider's image URL can be briefly unavailable right after the
            // generation response (storage propagation), so retry a few times
            // over ~6 s before giving up. Try the endpoint's Bearer key first
            // (some providers gate the file), then unauthenticated (others host
            // the file publicly and reject the key).
            let policy = classify_image_url(url, base_url);
            if !policy.fetch {
                return Err(ToolError::failure(
                    "the image provider returned an image link that cannot be fetched safely",
                ));
            }
            const RETRIES: usize = 3;
            let mut last_status: Option<reqwest::StatusCode> = None;
            let mut resp: Option<reqwest::Response> = None;
            for attempt in 0..RETRIES {
                if attempt > 0 {
                    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                }
                let send_authed = |key: &str| client.get(url).bearer_auth(key).send();
                let authed = if policy.attach_key {
                    send_authed(api_key).await
                } else {
                    client.get(url).send().await
                };
                match authed {
                    Ok(r) if r.status().is_success() => {
                        resp = Some(r);
                        break;
                    }
                    Ok(r) => {
                        last_status = Some(r.status());
                        // A 401/403 with the key suggests the file is public;
                        // try without auth on the next attempt.
                        let anon = client.get(url).send().await;
                        if let Ok(r2) = anon {
                            if r2.status().is_success() {
                                resp = Some(r2);
                                break;
                            }
                            last_status = Some(r2.status());
                        }
                    }
                    Err(_) => continue,
                }
            }
            let Some(resp) = resp else {
                return Err(ToolError::failure(format!(
                    "downloading the generated image failed (http {}) — the provider's image link is not retrievable",
                    last_status.map(|s| s.as_u16().to_string()).unwrap_or_else(|| "error".into())
                )));
            };
            let content_type = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok());
            if content_type
                .is_some_and(|v| v.starts_with("text/") || v.starts_with("application/json"))
            {
                return Err(ToolError::failure(
                    "The provider returned text instead of an image.",
                ));
            }
            let content_type = content_type
                .filter(|v| v.starts_with("image/"))
                .map(|v| v.split(';').next().unwrap_or(v).trim().to_string())
                .unwrap_or_else(|| "image/png".to_string());
            // Bound the download so a hostile/huge response cannot exhaust memory.
            if resp
                .content_length()
                .is_some_and(|n| n as usize > MAX_IMAGE_BYTES)
            {
                return Err(ToolError::failure("the generated image is too large"));
            }
            let bytes = resp.bytes().await.map_err(|_| {
                ToolError::failure("could not read the generated image from the provider")
            })?;
            if bytes.is_empty() {
                return Err(ToolError::failure("The provider returned an empty image."));
            }
            if bytes.len() > MAX_IMAGE_BYTES {
                return Err(ToolError::failure("the generated image is too large"));
            }
            let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
            out.push(json!({ "b64_json": b64, "mime": content_type }));
        } else {
            // A malformed inline response must also release the hold. Validate
            // without allocating a second full-size copy of the image.
            use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD};
            let b64 = img
                .get("b64_json")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let engine = if b64.ends_with('=') {
                &STANDARD
            } else {
                &STANDARD_NO_PAD
            };
            let mut reader = base64::read::DecoderReader::new(b64.as_bytes(), engine);
            let size = std::io::copy(&mut reader, &mut std::io::sink())
                .map_err(|_| ToolError::failure("The provider returned invalid image data."))?;
            if size == 0 || size > MAX_IMAGE_BYTES as u64 {
                return Err(ToolError::failure(
                    "The provider returned an empty or oversized image.",
                ));
            }
            out.push(img);
        }
    }
    Ok(out)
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
    // Pass through the provider's EXACT error text so debugging is possible.
    // Providers vary: OpenAI-style `{error:{message}}`, Anthropic-style
    // `{error:{type,message}}`, or a bare `{message}` / `{detail}` / string body.
    let candidates = [
        payload.pointer("/error/message").and_then(Value::as_str),
        payload.get("message").and_then(Value::as_str),
        payload.get("detail").and_then(Value::as_str),
        payload.get("error").and_then(Value::as_str),
    ];
    for c in candidates.into_iter().flatten() {
        if !c.trim().is_empty() {
            return c.trim().to_string();
        }
    }
    // No standard key: surface the raw JSON body (compact) so the exact provider
    // response is never silently dropped.
    match payload {
        Value::Null => fallback.to_string(),
        other => {
            let s = other.to_string();
            if s.is_empty() || s == "{}" {
                fallback.to_string()
            } else if s.len() > 2000 {
                // Truncate on a char boundary: provider bodies routinely contain
                // non-ASCII (localized error text, model names), and a raw byte
                // slice panics the handler if byte 2000 lands mid-codepoint.
                format!(
                    "{}[{} bytes]",
                    crate::tools::errors::truncate_chars(&s, 2000),
                    s.len()
                )
            } else {
                s
            }
        }
    }
}

/// Convert an unsuccessful image API response into a user/actionable tool error.
/// A 404 almost always means the endpoint base URL or operation path is wrong,
/// so mark it non-retryable to prevent the model from repeating the same call.
pub fn image_provider_http_error(
    operation: &str,
    status: reqwest::StatusCode,
    payload: &Value,
    raw: &str,
) -> ToolError {
    let detail = if payload.is_null() && !raw.trim().is_empty() {
        crate::tools::errors::truncate_chars(raw.trim(), 2000)
    } else {
        provider_error_message(payload, "image provider error")
    };
    let route_hint = if status == reqwest::StatusCode::NOT_FOUND {
        " Check the endpoint Base URL and operation path; OpenAI-compatible APIs commonly use a Base URL ending in /v1 and /images/generations or /images/edits."
    } else {
        ""
    };
    let message = format!(
        "{operation} failed (http {}): {detail}.{route_hint}",
        status.as_u16()
    );
    if status == reqwest::StatusCode::NOT_FOUND {
        ToolError::unavailable(message)
    } else {
        ToolError::failure(message)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A 1x1 PNG's base64 (well-known tiny image).
    const TINY_PNG_B64: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

    #[tokio::test]
    async fn image_requests_bill_partial_results_and_release_failures_before_returning() {
        use axum::{http::StatusCode, routing::post, Json, Router};
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };

        let calls = Arc::new(AtomicUsize::new(0));
        let requests = calls.clone();
        let app = Router::new().route(
            "/images/generations",
            post(move || {
                let index = requests.fetch_add(1, Ordering::SeqCst);
                async move {
                    let response = match index {
                        0 => return (StatusCode::BAD_GATEWAY, Json(json!({"message":"failed"}))),
                        1 => json!({"data":[{"b64_json":" "},{"url":""}]}),
                        2 => json!({"data":[{"b64_json":"invalid!"}]}),
                        _ => json!({"data":[
                            {"b64_json":TINY_PNG_B64},
                            {"b64_json":TINY_PNG_B64}
                        ]}),
                    };
                    (StatusCode::OK, Json(response))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let model = ResolvedMediaModel {
            provider: "mock".into(),
            model_id: "test".into(),
            display_name: "Test".into(),
            base_url: format!("http://{addr}"),
            api_key: "sk-test".into(),
            operation_paths: Default::default(),
        };
        let db = crate::database::init("sqlite::memory:").await.unwrap();
        crate::database::run_migrations(&db).await.unwrap();
        let uid: i64 = sqlx::query_scalar(
            "INSERT INTO users (email, password_hash) VALUES ('batch@example.test','x') RETURNING id",
        ).fetch_one(&db).await.unwrap();
        sqlx::query("UPDATE app_config SET value='4' WHERE key='credit_default_weekly_images'")
            .execute(&db)
            .await
            .unwrap();
        let generate = |count| {
            request_images(
                &db,
                uid,
                &model,
                ImageOperation::Generate,
                count,
                move |r| r.json(&json!({"n": count})),
            )
        };
        for _ in 0..3 {
            assert!(generate(4).await.is_err());
            let b = crate::usage::images::balance(&db, uid, crate::auth::now_unix())
                .await
                .unwrap();
            assert_eq!((b.used, b.reserved, b.remaining), (0, 0, 4));
        }
        assert_eq!(generate(4).await.unwrap().len(), 2);
        assert_eq!(generate(1).await.unwrap().len(), 1);
        let error = generate(2).await.unwrap_err();
        assert!(error.message.contains("1 of 4 image credits available"));
        assert_eq!(
            calls.load(Ordering::SeqCst),
            5,
            "blocked requests must stop before the provider"
        );
        let b = crate::usage::images::balance(&db, uid, crate::auth::now_unix())
            .await
            .unwrap();
        assert_eq!((b.used, b.reserved, b.remaining), (3, 0, 1));
    }

    #[tokio::test]
    async fn url_images_are_downloaded_and_inlined_as_base64() {
        use axum::routing::get;
        use axum::Router;
        use base64::Engine as _;
        let app = Router::new().route(
            "/img/1.png",
            get(|| async {
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(TINY_PNG_B64)
                    .unwrap();
                ([(axum::http::header::CONTENT_TYPE, "image/png")], bytes)
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let client = media_client().unwrap();
        let images = vec![json!({ "url": format!("http://{addr}/img/1.png") })];
        // The mock host matches the "base" so the Bearer key is attached, as it
        // would be for a real provider origin.
        let out = inline_image_urls(&client, images, "sk-test", &format!("http://{addr}"))
            .await
            .unwrap();
        assert_eq!(out[0]["mime"], "image/png");
        let b64 = out[0]["b64_json"].as_str().unwrap();
        assert_eq!(b64, TINY_PNG_B64);
    }

    #[tokio::test]
    async fn b64_images_pass_through_and_a_failed_download_is_an_error() {
        use axum::routing::get;
        use axum::Router;
        let app = Router::new().route(
            "/missing.png",
            get(|| async { axum::http::StatusCode::NOT_FOUND }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let client = media_client().unwrap();
        let base = format!("http://{addr}");
        // b64 entries pass through untouched.
        let pass = vec![json!({ "b64_json": "AAA", "mime": "image/png" })];
        let out = inline_image_urls(&client, pass, "sk", &base).await.unwrap();
        assert_eq!(out[0]["b64_json"], "AAA");

        // A failing URL download is an explicit tool failure (never a silent
        // broken image).
        let bad = vec![json!({ "url": format!("http://{addr}/missing.png") })];
        assert!(inline_image_urls(&client, bad, "sk", &base).await.is_err());
    }

    #[test]
    fn image_url_policy_blocks_ssrf_and_off_host_credentials() {
        // A private/metadata host is never fetched.
        let blocked =
            classify_image_url("http://169.254.169.254/latest/meta", "https://api.p.x/v1");
        assert!(!blocked.fetch);
        // A non-http scheme is refused.
        assert!(!classify_image_url("file:///etc/passwd", "https://api.p.x/v1").fetch);
        // A different host is fetched but never sent the provider key.
        let offhost = classify_image_url("https://attacker.example/x.png", "https://api.p.x/v1");
        assert!(offhost.fetch);
        assert!(!offhost.attach_key);
        // The provider's own host gets the key.
        let onhost = classify_image_url("https://api.p.x/files/1.png", "https://api.p.x/v1");
        assert!(onhost.fetch);
        assert!(onhost.attach_key);
    }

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

    #[test]
    fn b64_json_is_preferred_when_a_response_carries_both_url_and_b64() {
        // Providers (e.g. blablador) return BOTH a url and b64_json; the url may
        // require auth the client can't supply, so the inline b64 must win.
        let both = json!({
            "output_format": "png",
            "data": [{ "url": "https://api.example.com/images/x.png", "b64_json": "iVBORw0KGgoAAAA" }]
        });
        let out = extract_images(&both);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0]["b64_json"], "iVBORw0KGgoAAAA");
        assert!(out[0].get("url").is_none());
    }

    #[test]
    fn image_provider_404_is_actionable_and_non_retryable() {
        let error = image_provider_http_error(
            "Image generation",
            reqwest::StatusCode::NOT_FOUND,
            &Value::Null,
            "Not Found",
        );
        assert_eq!(error.code, "unavailable");
        assert!(error.message.contains("Not Found"));
        assert!(error.message.contains("Base URL"));
        assert!(error.message.contains("/v1"));
    }

    #[tokio::test]
    async fn alias_image_is_seeded_for_generation_and_editing() {
        let db = crate::database::init("sqlite::memory:").await.unwrap();
        crate::database::run_migrations(&db).await.unwrap();
        let operations: String = sqlx::query_scalar(
            "SELECT endpoint_operations FROM models
             WHERE provider = 'logfare' AND model_identifier = 'alias-image'",
        )
        .fetch_one(&db)
        .await
        .unwrap();
        assert!(row_supports_operation(
            &operations,
            "image_generation",
            "text_to_image"
        ));
        assert!(row_supports_operation(
            &operations,
            "image_generation",
            "image_to_image"
        ));
    }

    #[test]
    fn relative_image_urls_are_absolutized_against_the_endpoint_origin() {
        let rel = json!({ "data": [{ "url": "/files/abc.png" }] });
        let out = extract_images_with_base(&rel, Some("https://api.example.com/v1"));
        assert_eq!(out[0]["url"], "https://api.example.com/files/abc.png");

        // Absolute/data URLs are left untouched.
        let abs = json!({ "data": [{ "url": "https://cdn.example.com/x.png" }] });
        assert_eq!(
            extract_images_with_base(&abs, Some("https://api.example.com/v1"))[0]["url"],
            "https://cdn.example.com/x.png"
        );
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
        let master_key = seed_test_endpoint(&db, "https://example.test/v1", "sk-test").await;

        let mut cfg = Config::load();
        cfg.credential_master_key = Some(master_key);
        let config = std::sync::Arc::new(cfg);

        let resolved = resolve_model_for(&db, &config, uid, "vision", &["vision"]).await;
        let model = resolved.expect("a chat model with image input must serve vision");
        assert_eq!(model.model_id, "kimi-k3.1-pro");
    }
}
