//! Admin-managed inference endpoints.
//!
//! Every inference endpoint Sing AI talks to is described by one row in
//! `provider_connections` and driven by the single OpenAI-compatible adapter in
//! [`crate::providers::logfare`]. There is no per-provider code path: adding an
//! endpoint is a data change an administrator makes in the admin UI.
//!
//! This module owns:
//!   * reading endpoint rows (with the encrypted key decrypted in memory only),
//!   * building the provider registry from them,
//!   * validating/normalizing admin input,
//!
//! Environment variables are never a provider source: keys live in the DB.
//!
//! Secrets: the API key is stored encrypted (`encrypted_credentials`) and is
//! decrypted only to construct a provider. It is never returned by any API, never
//! logged, and never included in an error message.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;

use crate::config::{Config, Environment};
use crate::providers::credentials::{decrypt, encrypt, CredentialCipherkey};
use crate::providers::logfare::{ChatProtocol, EndpointConfig, OpenAiCompatProvider};
use crate::providers::traits::{ProviderBox, ProviderRegistry};

/// One admin-managed endpoint, as stored.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct EndpointRow {
    pub provider: String,
    pub label: Option<String>,
    pub base_url: Option<String>,
    pub default_model: Option<String>,
    pub timeout_seconds: i64,
    pub retry_count: i64,
    pub enabled: i64,
    pub sort_order: i64,
    pub notes: Option<String>,
    pub extra_headers: Option<String>,
    /// JSON object mapping an operation name to its request path (see
    /// [`default_operation_path`]). NULL/empty means "use the defaults".
    pub operation_paths: Option<String>,
    pub chat_protocol: String,
    /// Optional outbound User-Agent override for this endpoint. Empty means the
    /// reqwest default is sent. Some upstreams (e.g. certain OpenAI-compatible
    /// gateways) reject requests whose User-Agent looks like a generic client,
    /// so the admin can set a value they accept (e.g. what a browser sends).
    pub user_agent: Option<String>,
    pub encrypted_credentials: Option<String>,
}

/// The public (secret-free) view of an endpoint for the admin API.
#[derive(Debug, Clone, Serialize)]
pub struct EndpointDto {
    pub name: String,
    pub label: String,
    pub base_url: String,
    pub default_model: String,
    pub timeout_seconds: i64,
    pub retry_count: i64,
    pub enabled: bool,
    pub sort_order: i64,
    pub notes: String,
    /// Extra headers as a JSON object string (values are NOT secrets by contract,
    /// but the UI treats them as opaque).
    pub extra_headers: String,
    /// Per-operation request paths as a JSON object string, e.g.
    /// `{"chat":"/chat/completions","text_to_image":"/images/generations"}`.
    /// Empty means the built-in defaults apply.
    pub operation_paths: String,
    pub chat_protocol: ChatProtocol,
    /// Outbound User-Agent override (empty = reqwest default).
    pub user_agent: String,
    /// Whether a key is stored. The key itself is never returned.
    pub api_key_configured: bool,
    /// Whether this endpoint is currently usable (enabled + key present).
    pub configured: bool,
    /// How many additional rotation keys are stored for this provider (beyond the
    /// primary key on the endpoint row).
    #[serde(default)]
    pub extra_key_count: i64,
}

/// Admin input for creating/updating an endpoint.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct EndpointInput {
    /// Endpoint key (matches `models.provider`). Immutable after creation.
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub default_model: Option<String>,
    #[serde(default)]
    pub timeout_seconds: Option<i64>,
    #[serde(default)]
    pub retry_count: Option<i64>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub sort_order: Option<i64>,
    #[serde(default)]
    pub notes: Option<String>,
    /// JSON object string of extra headers.
    #[serde(default)]
    pub extra_headers: Option<String>,
    /// JSON object string of per-operation request paths. An empty string clears
    /// the override (built-in defaults apply).
    #[serde(default)]
    pub operation_paths: Option<String>,
    /// Outbound User-Agent override for this endpoint (empty = reqwest default).
    #[serde(default)]
    pub user_agent: Option<String>,
    #[serde(default)]
    pub chat_protocol: Option<ChatProtocol>,
    /// A new API key. Empty string clears the stored key; `None` leaves it as-is.
    #[serde(default)]
    pub api_key: Option<String>,
}

/// Normalize an endpoint key: lowercase, `[a-z0-9_-]`, 1..=48 chars.
pub fn normalize_name(raw: &str) -> Result<String, String> {
    let name = raw.trim().to_lowercase();
    if name.is_empty() {
        return Err("endpoint name is required".into());
    }
    if name.len() > 48 {
        return Err("endpoint name must be 48 characters or fewer".into());
    }
    if !name
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
    {
        return Err("endpoint name may only contain a-z, 0-9, '-' and '_'".into());
    }
    Ok(name)
}

/// Validate a base URL: must be http(s) and have a host.
pub fn validate_base_url(raw: &str) -> Result<String, String> {
    let url = raw.trim().trim_end_matches('/');
    if url.is_empty() {
        return Err("base URL is required".into());
    }
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
        .ok_or_else(|| "base URL must start with http:// or https://".to_string())?;
    if rest.is_empty() || rest.starts_with('/') {
        return Err("base URL must include a host".into());
    }
    Ok(url.to_string())
}

/// Validate extra headers: a JSON object of string → string.
pub fn validate_extra_headers(raw: &str) -> Result<Option<String>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let value: serde_json::Value = serde_json::from_str(trimmed)
        .map_err(|_| "extra headers must be a JSON object".to_string())?;
    let obj = value
        .as_object()
        .ok_or_else(|| "extra headers must be a JSON object".to_string())?;
    let mut out = serde_json::Map::new();
    for (k, v) in obj {
        let key = k.trim();
        if key.is_empty() {
            return Err("header names must not be empty".into());
        }
        // Reject header injection: no CR/LF in names or values.
        if key.contains(['\r', '\n']) {
            return Err("header names must not contain newlines".into());
        }
        let val = v
            .as_str()
            .ok_or_else(|| "header values must be strings".to_string())?;
        if val.contains(['\r', '\n']) {
            return Err("header values must not contain newlines".into());
        }
        out.insert(key.to_string(), serde_json::Value::String(val.to_string()));
    }
    if out.is_empty() {
        return Ok(None);
    }
    Ok(Some(serde_json::Value::Object(out).to_string()))
}

/// The canonical operation names an endpoint may route, in display order.
pub const OPERATIONS: &[&str] = &[
    "chat",
    "text_to_image",
    "image_to_image",
    "image_variation",
    "vision",
    // OpenAI-compatible `/v1/audio/transcriptions` (Whisper-style, multipart).
    "audio_transcription",
];

/// The built-in request path for an operation. Used when an endpoint does not
/// override it, so existing endpoints keep working unchanged.
pub fn default_operation_path(op: &str) -> &'static str {
    match op {
        "text_to_image" => "/images/generations",
        "image_to_image" => "/images/edits",
        "image_variation" => "/images/variations",
        // Vision is a chat-completions call with an image content part.
        "vision" | "chat" => "/chat/completions",
        "audio_transcription" => "/audio/transcriptions",
        _ => "/chat/completions",
    }
}

/// Validate per-operation paths: a JSON object of operation → path. Only known
/// operations are accepted; every path must be a rooted, single-line path (no
/// scheme/host, no CR/LF) so an endpoint cannot be redirected to another origin.
pub fn validate_operation_paths(raw: &str) -> Result<Option<String>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let value: serde_json::Value = serde_json::from_str(trimmed)
        .map_err(|_| "operation paths must be a JSON object".to_string())?;
    let obj = value
        .as_object()
        .ok_or_else(|| "operation paths must be a JSON object".to_string())?;
    let mut out = serde_json::Map::new();
    for (k, v) in obj {
        let op = k.trim();
        if !OPERATIONS.contains(&op) {
            return Err(format!(
                "unknown operation '{op}' (expected one of: {})",
                OPERATIONS.join(", ")
            ));
        }
        let path = v
            .as_str()
            .ok_or_else(|| "operation paths must be strings".to_string())?
            .trim();
        if path.is_empty() {
            continue;
        }
        if !path.starts_with('/') {
            return Err(format!("path for '{op}' must start with '/'"));
        }
        if path.contains(['\r', '\n']) || path.contains("://") {
            return Err(format!("path for '{op}' must be a relative path"));
        }
        out.insert(op.to_string(), serde_json::Value::String(path.to_string()));
    }
    if out.is_empty() {
        return Ok(None);
    }
    Ok(Some(serde_json::Value::Object(out).to_string()))
}

/// Parse stored operation paths into a lookup. Unknown/invalid entries are
/// ignored so a malformed value can never break inference.
pub fn parse_operation_paths(raw: Option<&str>) -> HashMap<String, String> {
    let Some(raw) = raw else {
        return HashMap::new();
    };
    let Ok(serde_json::Value::Object(map)) = serde_json::from_str::<serde_json::Value>(raw) else {
        return HashMap::new();
    };
    map.into_iter()
        .filter_map(|(k, v)| v.as_str().map(|s| (k, s.to_string())))
        .collect()
}

/// Resolve the request path for `op` on an endpoint: the endpoint's override when
/// present, otherwise the built-in default.
pub fn operation_path(paths: &HashMap<String, String>, op: &str) -> String {
    paths
        .get(op)
        .cloned()
        .unwrap_or_else(|| default_operation_path(op).to_string())
}

/// Parse stored extra headers into a header list.
fn parse_headers(raw: Option<&str>) -> Vec<(String, String)> {
    let Some(raw) = raw else { return Vec::new() };
    let Ok(serde_json::Value::Object(map)) = serde_json::from_str::<serde_json::Value>(raw) else {
        return Vec::new();
    };
    map.into_iter()
        .filter_map(|(k, v)| v.as_str().map(|s| (k, s.to_string())))
        .collect()
}

/// The default base URL for a well-known endpoint name.
fn default_base_url(name: &str) -> String {
    match name {
        "freeinference" => "https://freeinference.org/v1".to_string(),
        _ => "https://logfare.ai/v1".to_string(),
    }
}

/// The default model for a well-known endpoint name.
fn default_model(name: &str) -> String {
    format!("{name}/auto")
}

/// Load every endpoint row (ordered for display).
pub async fn load_rows(db: &SqlitePool) -> Result<Vec<EndpointRow>, sqlx::Error> {
    sqlx::query_as::<_, EndpointRow>(
        "SELECT provider, label, base_url, default_model, timeout_seconds, retry_count,
                enabled, sort_order, notes, extra_headers, operation_paths, chat_protocol, user_agent, encrypted_credentials
         FROM provider_connections
         ORDER BY sort_order, provider",
    )
    .fetch_all(db)
    .await
}

/// Load all keys for one provider, ordered by (priority ASC, created_at ASC).
/// Returns decrypted plaintext keys (in memory only) paired with an empty second
/// element reserved for future metadata; the registry uses the key strings.
pub async fn load_keys(
    db: &SqlitePool,
    provider: &str,
    cipher: &CredentialCipherkey,
) -> Result<Vec<(String, String)>, sqlx::Error> {
    #[derive(sqlx::FromRow)]
    struct KeyRow {
        encrypted_credentials: String,
    }
    let rows: Vec<KeyRow> = sqlx::query_as(
        "SELECT encrypted_credentials FROM provider_keys
         WHERE provider = ?
         ORDER BY priority ASC, created_at ASC",
    )
    .bind(provider)
    .fetch_all(db)
    .await?;
    let mut out = Vec::new();
    for row in rows {
        if let Ok(key) = decrypt(cipher, &row.encrypted_credentials) {
            if !key.trim().is_empty() {
                out.push((key, String::new()));
            }
        }
    }
    Ok(out)
}

/// Convert a stored row into the secret-free admin DTO.
pub fn to_dto(row: &EndpointRow) -> EndpointDto {
    let name = row.provider.clone();
    EndpointDto {
        label: row.label.clone().unwrap_or_else(|| name.clone()),
        base_url: row
            .base_url
            .clone()
            .unwrap_or_else(|| default_base_url(&name)),
        default_model: row
            .default_model
            .clone()
            .unwrap_or_else(|| default_model(&name)),
        timeout_seconds: row.timeout_seconds,
        retry_count: row.retry_count,
        enabled: row.enabled != 0,
        sort_order: row.sort_order,
        notes: row.notes.clone().unwrap_or_default(),
        extra_headers: row.extra_headers.clone().unwrap_or_default(),
        operation_paths: row.operation_paths.clone().unwrap_or_default(),
        user_agent: row.user_agent.clone().unwrap_or_default(),
        chat_protocol: ChatProtocol::from_stored(&row.chat_protocol),
        api_key_configured: row.encrypted_credentials.is_some(),
        configured: row.enabled != 0 && row.encrypted_credentials.is_some(),
        extra_key_count: 0,
        name,
    }
}

/// Build the provider registry from the database. Admin-managed endpoint rows are
/// the only source of providers: no environment keys, no hardcoded provider names.
///
/// Rules:
///   * The mock provider is registered in development only (deterministic tests).
///   * Every enabled endpoint row with at least one decryptable key becomes a
///     rotating provider over all its keys. Auto mode routes through them on
///     transient failure.
pub async fn build_registry(config: &Config, db: &SqlitePool) -> ProviderRegistry {
    let mut reg: ProviderRegistry = HashMap::new();

    if config.environment == Environment::Development {
        reg.insert(
            "mock".to_string(),
            std::sync::Arc::new(crate::providers::mock::MockProvider::new(true)) as ProviderBox,
        );
    }

    let cipher = match config
        .credential_master_key
        .map(CredentialCipherkey::from_key)
    {
        Some(c) => c,
        None => return reg,
    };

    let rows = load_rows(db).await.unwrap_or_default();

    for row in &rows {
        if row.enabled == 0 {
            continue;
        }
        let base_url = row
            .base_url
            .clone()
            .unwrap_or_else(|| default_base_url(&row.provider));
        // The endpoint's PRIMARY key lives on the endpoint row itself. Additional
        // keys (for Auto-mode rotation) live in provider_keys. The primary key is
        // tried FIRST, then the extra keys in their priority order.
        let mut keys: Vec<String> = Vec::new();
        if let Some(enc) = row.encrypted_credentials.as_deref() {
            if let Ok(k) = decrypt(&cipher, enc) {
                if !k.trim().is_empty() {
                    keys.push(k);
                }
            }
        }
        if let Ok(extra) = load_keys(db, &row.provider, &cipher).await {
            keys.extend(extra.into_iter().map(|(k, _)| k));
        }
        let keys: Vec<String> = keys;
        if keys.is_empty() {
            continue;
        }
        let endpoint_config = EndpointConfig {
            name: row.provider.clone(),
            label: row.label.clone(),
            api_key: keys[0].clone(),
            base_url,
            default_model: row
                .default_model
                .clone()
                .unwrap_or_else(|| default_model(&row.provider)),
            timeout: std::time::Duration::from_secs(row.timeout_seconds.max(1) as u64),
            retry_count: row.retry_count.max(1) as usize,
            extra_headers: parse_headers(row.extra_headers.as_deref()),
            operation_paths: parse_operation_paths(row.operation_paths.as_deref()),
            user_agent: row.user_agent.clone().unwrap_or_default(),
            chat_protocol: ChatProtocol::from_stored(&row.chat_protocol),
        };
        let provider: ProviderBox = if keys.len() == 1 {
            std::sync::Arc::new(OpenAiCompatProvider::from_endpoint(endpoint_config))
        } else {
            std::sync::Arc::new(crate::providers::rotate::RotatingProvider::new(
                endpoint_config,
                keys,
            ))
        };
        reg.insert(row.provider.clone(), provider);
    }

    // Development only: a seeded model whose endpoint has no row (fresh DB) is
    // served by the deterministic mock so the dev chat still works offline.
    if config.environment == Environment::Development {
        let model_providers: Vec<String> =
            sqlx::query_scalar("SELECT DISTINCT provider FROM models")
                .fetch_all(db)
                .await
                .unwrap_or_default();
        for name in model_providers {
            reg.entry(name).or_insert_with(|| {
                std::sync::Arc::new(crate::providers::mock::MockProvider::new(true)) as ProviderBox
            });
        }
    }

    reg
}

/// Create or update an endpoint from admin input. Returns the stored row.
///
/// `name` is required when creating; when updating, the path name wins.
pub async fn upsert(
    db: &SqlitePool,
    cipher: Option<&CredentialCipherkey>,
    name: &str,
    input: &EndpointInput,
) -> Result<EndpointRow, String> {
    let name = normalize_name(name)?;

    if let Some(timeout) = input.timeout_seconds {
        if !(1..=3600).contains(&timeout) {
            return Err("timeout_seconds must be between 1 and 3600".into());
        }
    }
    if let Some(retries) = input.retry_count {
        if !(1..=10).contains(&retries) {
            return Err("retry_count must be between 1 and 10".into());
        }
    }
    let base_url = match input.base_url.as_deref() {
        Some(v) if !v.trim().is_empty() => Some(validate_base_url(v)?),
        _ => None,
    };
    let extra_headers = match input.extra_headers.as_deref() {
        Some(v) => validate_extra_headers(v)?,
        None => None,
    };
    let operation_paths = match input.operation_paths.as_deref() {
        Some(v) => validate_operation_paths(v)?,
        None => None,
    };
    let chat_protocol = input
        .chat_protocol
        .map(|protocol| protocol.as_str().to_string());

    // Encrypt a new key when one was supplied. An explicit empty string clears it.
    let (encrypted, key_action) = match input.api_key.as_deref() {
        Some(key) if !key.trim().is_empty() => {
            let cipher = cipher.ok_or_else(|| {
                "SING_CREDENTIAL_MASTER_KEY is required to store provider keys".to_string()
            })?;
            (
                Some(encrypt(cipher, key.trim()).map_err(|_| "could not encrypt key".to_string())?),
                true,
            )
        }
        Some(_) => (None, true),
        None => (None, false),
    };

    let existing: Option<i64> =
        sqlx::query_scalar("SELECT id FROM provider_connections WHERE provider = ? LIMIT 1")
            .bind(&name)
            .fetch_optional(db)
            .await
            .map_err(|_| "database error".to_string())?;

    let now = crate::auth::now_unix();
    match existing {
        None => {
            sqlx::query(
                "INSERT INTO provider_connections
                 (user_id, provider, label, authorization_status, encrypted_credentials,
                  base_url, default_model, timeout_seconds, retry_count, enabled,
                  sort_order, notes, extra_headers, operation_paths, chat_protocol, user_agent, created_at, updated_at)
                 VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(&name)
            .bind(
                input
                    .label
                    .as_deref()
                    .map(str::trim)
                    .filter(|v| !v.is_empty()),
            )
            .bind(if encrypted.is_some() {
                "authorized"
            } else {
                "not_authorized"
            })
            .bind(encrypted.as_deref())
            .bind(base_url.as_deref())
            .bind(
                input
                    .default_model
                    .as_deref()
                    .map(str::trim)
                    .filter(|v| !v.is_empty()),
            )
            .bind(input.timeout_seconds.unwrap_or(120))
            .bind(input.retry_count.unwrap_or(3))
            .bind(input.enabled.unwrap_or(true) as i64)
            .bind(input.sort_order.unwrap_or(0))
            .bind(input.notes.as_deref())
            .bind(extra_headers.as_deref())
            .bind(operation_paths.as_deref())
            .bind(chat_protocol.as_deref().unwrap_or("chat_completions"))
            .bind(input.user_agent.as_deref().map(str::trim).filter(|v| !v.is_empty()))
            .bind(now)
            .bind(now)
            .execute(db)
            .await
            .map_err(|_| "database error".to_string())?;
        }
        Some(_) => {
            sqlx::query(
                "UPDATE provider_connections SET
                   label = COALESCE(?, label),
                   base_url = COALESCE(?, base_url),
                   default_model = COALESCE(?, default_model),
                   timeout_seconds = COALESCE(?, timeout_seconds),
                   retry_count = COALESCE(?, retry_count),
                   enabled = COALESCE(?, enabled),
                   sort_order = COALESCE(?, sort_order),
                   notes = COALESCE(?, notes),
                   extra_headers = COALESCE(?, extra_headers),
                   operation_paths = CASE WHEN ? THEN ? ELSE operation_paths END,
                   chat_protocol = COALESCE(?, chat_protocol),
                   user_agent = CASE WHEN ? THEN ? ELSE user_agent END,
                   encrypted_credentials = CASE WHEN ? THEN ? ELSE encrypted_credentials END,
                   authorization_status = CASE WHEN ? THEN
                       (CASE WHEN ? IS NULL THEN 'not_authorized' ELSE 'authorized' END)
                     ELSE authorization_status END,
                   updated_at = ?
                 WHERE provider = ?",
            )
            .bind(
                input
                    .label
                    .as_deref()
                    .map(str::trim)
                    .filter(|v| !v.is_empty()),
            )
            .bind(base_url.as_deref())
            .bind(
                input
                    .default_model
                    .as_deref()
                    .map(str::trim)
                    .filter(|v| !v.is_empty()),
            )
            .bind(input.timeout_seconds)
            .bind(input.retry_count)
            .bind(input.enabled.map(|v| v as i64))
            .bind(input.sort_order)
            .bind(input.notes.as_deref())
            .bind(extra_headers.as_deref())
            .bind(input.operation_paths.is_some())
            .bind(operation_paths.as_deref())
            .bind(chat_protocol.as_deref())
            .bind(input.user_agent.is_some())
            .bind(
                input
                    .user_agent
                    .as_deref()
                    .map(str::trim)
                    .filter(|v| !v.is_empty()),
            )
            .bind(key_action)
            .bind(encrypted.as_deref())
            .bind(key_action)
            .bind(encrypted.as_deref())
            .bind(now)
            .bind(&name)
            .execute(db)
            .await
            .map_err(|_| "database error".to_string())?;
        }
    }

    let row = sqlx::query_as::<_, EndpointRow>(
        "SELECT provider, label, base_url, default_model, timeout_seconds, retry_count,
                enabled, sort_order, notes, extra_headers, operation_paths, chat_protocol, user_agent, encrypted_credentials
         FROM provider_connections WHERE provider = ? LIMIT 1",
    )
    .bind(&name)
    .fetch_one(db)
    .await
    .map_err(|_| "database error".to_string())?;
    Ok(row)
}

/// Number of models still routed through an endpoint.
pub async fn model_count(db: &SqlitePool, name: &str) -> Result<i64, String> {
    sqlx::query_scalar("SELECT COUNT(*) FROM models WHERE provider = ?")
        .bind(name)
        .fetch_one(db)
        .await
        .map_err(|_| "database error".to_string())
}

/// Permanently delete an endpoint row. Returns `false` when no such endpoint exists.
/// Callers must check [`model_count`] first: models reference endpoints by name only.
pub async fn delete(db: &SqlitePool, name: &str) -> Result<bool, String> {
    let res = sqlx::query("DELETE FROM provider_connections WHERE provider = ?")
        .bind(name)
        .execute(db)
        .await
        .map_err(|_| "database error".to_string())?;
    let _ = sqlx::query("DELETE FROM provider_keys WHERE provider = ?")
        .bind(name)
        .execute(db)
        .await;
    Ok(res.rows_affected() > 0)
}

// ---------------------------------------------------------------------------
// Multiple API keys per provider
// ---------------------------------------------------------------------------

/// One stored API key for a provider (secret-free admin view).
#[derive(Debug, Clone, Serialize)]
pub struct ProviderKeyDto {
    pub id: i64,
    pub provider: String,
    /// Optional human label for the key (e.g. "primary", "backup").
    pub label: String,
    /// Try order (1 = first). Lower numbers are tried first.
    pub priority: i64,
    /// Whether a key is stored for this row (always true for stored rows).
    pub configured: bool,
    /// Whether this key is the endpoint's primary key (the one stored directly on
    /// the endpoint row).
    pub is_primary: bool,
}

/// Admin input for adding a key to a provider.
#[derive(Debug, Clone, Deserialize)]
pub struct ProviderKeyInput {
    /// The endpoint (provider) name this key belongs to. The admin route also
    /// overrides this from the URL path segment, so it may be omitted by callers.
    #[serde(default)]
    pub provider: String,
    /// The plaintext key. Stored encrypted; never returned.
    pub api_key: String,
    /// Optional human label.
    #[serde(default)]
    pub label: Option<String>,
    /// Try order (lower = tried first).
    #[serde(default)]
    pub priority: Option<i64>,
}

/// List every stored key for a provider (secret-free).
pub async fn list_keys(db: &SqlitePool, provider: &str) -> Result<Vec<ProviderKeyDto>, String> {
    #[derive(sqlx::FromRow)]
    struct Row {
        id: i64,
        provider: String,
        label: Option<String>,
        priority: i64,
    }
    let rows: Vec<Row> = sqlx::query_as(
        "SELECT id, provider, label, priority FROM provider_keys
         WHERE provider = ? ORDER BY priority ASC, created_at ASC",
    )
    .bind(provider)
    .fetch_all(db)
    .await
    .map_err(|_| "database error".to_string())?;
    Ok(rows
        .into_iter()
        .map(|r| ProviderKeyDto {
            id: r.id,
            provider: r.provider,
            label: r.label.unwrap_or_default(),
            priority: r.priority,
            configured: true,
            is_primary: false,
        })
        .collect())
}

/// Add a key to a provider. The key is encrypted before it is stored.
pub async fn add_key(
    db: &SqlitePool,
    cipher: Option<&CredentialCipherkey>,
    input: &ProviderKeyInput,
) -> Result<ProviderKeyDto, String> {
    let provider = normalize_name(&input.provider)?;
    let key = input.api_key.trim();
    if key.is_empty() {
        return Err("API key is required".into());
    }
    let cipher = cipher.ok_or_else(|| {
        "SING_CREDENTIAL_MASTER_KEY is required to store provider keys".to_string()
    })?;
    let encrypted = encrypt(cipher, key).map_err(|_| "could not encrypt key".to_string())?;
    let now = crate::auth::now_unix();
    let id: i64 = sqlx::query_scalar(
        "INSERT INTO provider_keys (provider, label, encrypted_credentials, priority, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
    )
    .bind(&provider)
    .bind(
        input
            .label
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty()),
    )
    .bind(&encrypted)
    .bind(input.priority.unwrap_or(10))
    .bind(now)
    .bind(now)
    .fetch_one(db)
    .await
    .map_err(|_| "database error".to_string())?;
    Ok(ProviderKeyDto {
        id,
        provider,
        label: input
            .label
            .clone()
            .map(|v| v.trim().to_string())
            .unwrap_or_default(),
        priority: input.priority.unwrap_or(10),
        configured: true,
        is_primary: false,
    })
}

/// Delete one stored key by id. Returns `false` when the key does not exist.
pub async fn delete_key(db: &SqlitePool, id: i64) -> Result<bool, String> {
    let res = sqlx::query("DELETE FROM provider_keys WHERE id = ?")
        .bind(id)
        .execute(db)
        .await
        .map_err(|_| "database error".to_string())?;
    Ok(res.rows_affected() > 0)
}

/// Reorder a key (its try position). Lower priority = tried first.
pub async fn set_key_priority(db: &SqlitePool, id: i64, priority: i64) -> Result<(), String> {
    let res = sqlx::query("UPDATE provider_keys SET priority = ?, updated_at = ? WHERE id = ?")
        .bind(priority)
        .bind(crate::auth::now_unix())
        .bind(id)
        .execute(db)
        .await
        .map_err(|_| "database error".to_string())?;
    if res.rows_affected() == 0 {
        return Err("key not found".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_endpoint_names() {
        assert_eq!(normalize_name("  My-Endpoint ").unwrap(), "my-endpoint");
        assert!(normalize_name("").is_err());
        assert!(normalize_name("bad name").is_err());
        assert!(normalize_name("bad/name").is_err());
        assert!(normalize_name(&"a".repeat(49)).is_err());
    }

    #[test]
    fn validates_base_urls() {
        assert_eq!(
            validate_base_url("https://api.example.com/v1/").unwrap(),
            "https://api.example.com/v1"
        );
        assert!(validate_base_url("ftp://x").is_err());
        assert!(validate_base_url("https://").is_err());
        assert!(validate_base_url("").is_err());
    }

    #[test]
    fn validates_extra_headers_and_rejects_injection() {
        assert_eq!(validate_extra_headers("").unwrap(), None);
        assert_eq!(
            validate_extra_headers(r#"{"X-Org":"abc"}"#).unwrap(),
            Some(r#"{"X-Org":"abc"}"#.to_string())
        );
        assert!(validate_extra_headers("not json").is_err());
        assert!(validate_extra_headers(r#"{"X":"a\r\nInjected: 1"}"#).is_err());
        assert!(validate_extra_headers(r#"{"X":1}"#).is_err());
    }

    #[test]
    fn parses_stored_headers() {
        let h = parse_headers(Some(r#"{"A":"1","B":"2"}"#));
        assert_eq!(h.len(), 2);
        assert!(parse_headers(Some("garbage")).is_empty());
        assert!(parse_headers(None).is_empty());
    }

    #[test]
    fn validates_operation_paths() {
        // Empty clears the override.
        assert_eq!(validate_operation_paths("").unwrap(), None);
        // A known operation with a rooted path is accepted.
        let ok = validate_operation_paths(r#"{"text_to_image":"/v2/images/generate"}"#)
            .unwrap()
            .expect("a valid override must be stored");
        assert!(ok.contains("/v2/images/generate"));
        // Unknown operations, non-rooted paths and absolute URLs are rejected.
        assert!(validate_operation_paths(r#"{"nonsense":"/x"}"#).is_err());
        assert!(validate_operation_paths(r#"{"chat":"chat/completions"}"#).is_err());
        assert!(validate_operation_paths(r#"{"chat":"https://evil.test/x"}"#).is_err());
        assert!(validate_operation_paths("not json").is_err());
    }

    #[test]
    fn operation_path_falls_back_to_defaults() {
        let mut paths = HashMap::new();
        // No override → the built-in default for each operation.
        assert_eq!(operation_path(&paths, "chat"), "/chat/completions");
        assert_eq!(
            operation_path(&paths, "text_to_image"),
            "/images/generations"
        );
        assert_eq!(operation_path(&paths, "image_to_image"), "/images/edits");
        assert_eq!(
            operation_path(&paths, "image_variation"),
            "/images/variations"
        );
        assert_eq!(operation_path(&paths, "vision"), "/chat/completions");
        // An override wins for exactly that operation.
        paths.insert("text_to_image".to_string(), "/v2/gen".to_string());
        assert_eq!(operation_path(&paths, "text_to_image"), "/v2/gen");
        assert_eq!(operation_path(&paths, "image_to_image"), "/images/edits");
    }

    #[test]
    fn parses_stored_operation_paths() {
        let p = parse_operation_paths(Some(r#"{"chat":"/v1/chat"}"#));
        assert_eq!(p.get("chat").map(String::as_str), Some("/v1/chat"));
        assert!(parse_operation_paths(Some("garbage")).is_empty());
        assert!(parse_operation_paths(None).is_empty());
    }

    #[tokio::test]
    async fn endpoint_protocol_is_persisted_and_defaults_for_existing_clients() {
        let db = crate::database::init("sqlite::memory:").await.unwrap();
        crate::database::run_migrations(&db).await.unwrap();
        sqlx::query(
            "INSERT INTO users (email, password_hash) VALUES ('endpoint@test.dev', 'hash')",
        )
        .execute(&db)
        .await
        .unwrap();

        let responses = upsert(
            &db,
            None,
            "responses-test",
            &EndpointInput {
                label: Some("Responses".into()),
                base_url: Some("https://api.example.test/v1".into()),
                chat_protocol: Some(ChatProtocol::Responses),
                ..EndpointInput::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(responses.chat_protocol, "responses");
        assert_eq!(to_dto(&responses).chat_protocol, ChatProtocol::Responses);

        // Existing clients that do not send this field remain Chat Completions.
        let legacy = upsert(&db, None, "legacy-test", &EndpointInput::default())
            .await
            .unwrap();
        assert_eq!(legacy.chat_protocol, "chat_completions");

        let updated = upsert(
            &db,
            None,
            "responses-test",
            &EndpointInput {
                chat_protocol: Some(ChatProtocol::ChatCompletions),
                ..EndpointInput::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(updated.chat_protocol, "chat_completions");
    }
}
