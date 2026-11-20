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
//!   * the environment-variable fallback used before any row exists.
//!
//! Secrets: the API key is stored encrypted (`encrypted_credentials`) and is
//! decrypted only to construct a provider. It is never returned by any API, never
//! logged, and never included in an error message.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;

use crate::config::{Config, Environment};
use crate::providers::credentials::{decrypt, encrypt, CredentialCipherkey};
use crate::providers::logfare::{EndpointConfig, OpenAiCompatProvider};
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
    /// Whether a key is stored. The key itself is never returned.
    pub api_key_configured: bool,
    /// Whether this endpoint is currently usable (enabled + key present).
    pub configured: bool,
}

/// Admin input for creating/updating an endpoint.
#[derive(Debug, Clone, Deserialize)]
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
                enabled, sort_order, notes, extra_headers, encrypted_credentials
         FROM provider_connections
         ORDER BY sort_order, provider",
    )
    .fetch_all(db)
    .await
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
        api_key_configured: row.encrypted_credentials.is_some(),
        configured: row.enabled != 0 && row.encrypted_credentials.is_some(),
        name,
    }
}

/// Build the provider registry from the database, falling back to environment
/// configuration for endpoints that have no row yet (first boot / dev).
///
/// Rules:
///   * The mock provider is registered in development only (deterministic tests).
///   * Every enabled endpoint row with a decryptable key becomes a provider.
///   * When NO row exists for `logfare`/`freeinference`, the environment key (if
///     set) is used, so a fresh checkout works without touching the admin UI.
pub async fn build_registry(config: &Config, db: &SqlitePool) -> ProviderRegistry {
    let mut reg: ProviderRegistry = HashMap::new();

    if config.environment == Environment::Development {
        reg.insert(
            "mock".to_string(),
            std::sync::Arc::new(crate::providers::mock::MockProvider::new(true)) as ProviderBox,
        );
    }

    let cipher = config
        .credential_master_key
        .map(CredentialCipherkey::from_key);

    let rows = load_rows(db).await.unwrap_or_default();
    let mut seen: Vec<String> = Vec::new();

    for row in &rows {
        seen.push(row.provider.clone());
        if row.enabled == 0 {
            continue;
        }
        let key = match (row.encrypted_credentials.as_deref(), cipher.as_ref()) {
            (Some(enc), Some(cipher)) => decrypt(cipher, enc).ok(),
            _ => None,
        };
        let Some(key) = key.filter(|k| !k.trim().is_empty()) else {
            continue;
        };
        let provider = OpenAiCompatProvider::from_endpoint(EndpointConfig {
            name: row.provider.clone(),
            label: row.label.clone(),
            api_key: key,
            base_url: row
                .base_url
                .clone()
                .unwrap_or_else(|| default_base_url(&row.provider)),
            default_model: row
                .default_model
                .clone()
                .unwrap_or_else(|| default_model(&row.provider)),
            timeout: std::time::Duration::from_secs(row.timeout_seconds.max(1) as u64),
            retry_count: row.retry_count.max(1) as usize,
            extra_headers: parse_headers(row.extra_headers.as_deref()),
        });
        reg.insert(
            row.provider.clone(),
            std::sync::Arc::new(provider) as ProviderBox,
        );
    }

    // Environment fallback for the two built-in endpoints when no row exists.
    if !seen.iter().any(|n| n == "logfare") {
        if let Some(key) = config.logfare.api_key.as_deref().filter(|k| !k.is_empty()) {
            let provider = OpenAiCompatProvider::logfare(
                key.to_string(),
                config.logfare.base_url.clone(),
                config.logfare.default_model.clone(),
            );
            reg.insert(
                "logfare".to_string(),
                std::sync::Arc::new(provider) as ProviderBox,
            );
        } else if config.environment == Environment::Development {
            // No owner key: `logfare/auto` is served by the mock in dev only.
            reg.insert(
                "logfare".to_string(),
                std::sync::Arc::new(crate::providers::mock::MockProvider::new(true)) as ProviderBox,
            );
        }
    }
    if !seen.iter().any(|n| n == "freeinference") {
        if let Some(key) = config
            .freeinference
            .api_key
            .as_deref()
            .filter(|k| !k.is_empty())
        {
            let provider = OpenAiCompatProvider::freeinference(
                key.to_string(),
                config.freeinference.base_url.clone(),
                config.freeinference.default_model.clone(),
            );
            reg.insert(
                "freeinference".to_string(),
                std::sync::Arc::new(provider) as ProviderBox,
            );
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
                  sort_order, notes, extra_headers, created_at, updated_at)
                 VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
                enabled, sort_order, notes, extra_headers, encrypted_credentials
         FROM provider_connections WHERE provider = ? LIMIT 1",
    )
    .bind(&name)
    .fetch_one(db)
    .await
    .map_err(|_| "database error".to_string())?;
    Ok(row)
}

/// Disable an endpoint and clear its stored key (soft delete: models keep their
/// provider reference so history stays readable).
pub async fn disable(db: &SqlitePool, name: &str) -> Result<(), String> {
    let name = normalize_name(name)?;
    sqlx::query(
        "UPDATE provider_connections
         SET enabled = 0, encrypted_credentials = NULL,
             authorization_status = 'not_authorized', updated_at = ?
         WHERE provider = ?",
    )
    .bind(crate::auth::now_unix())
    .bind(&name)
    .execute(db)
    .await
    .map_err(|_| "database error".to_string())?;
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
}
