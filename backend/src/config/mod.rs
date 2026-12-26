//! Application configuration.
//!
//! All configuration is read from environment variables (with sane defaults
//! for local development). Nothing secret is ever hardcoded.
//!
//! Environment files:
//!   * In development, `backend/.env` (relative to the crate) is loaded
//!     automatically and provides every non-secret and secret value unless the
//!     process environment already defines it (real env vars win).
//!   * In production, config comes from the process environment (systemd
//!     `EnvironmentFile`); dotenv is never used so secrets are not read from
//!     files beside the binary.

use std::env;
use std::path::PathBuf;

/// The application environment.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Environment {
    Development,
    Production,
}

impl Environment {
    /// Parse an environment name string (`"development"` | `"production"`).
    ///
    /// Recognizes the explicit spellings `production`/`prod` and
    /// `development`/`dev` (case-insensitive). Any other value is rejected by the
    /// caller ([`Config::from_env`] panics on `None`) rather than silently
    /// defaulting to development — a typo such as `SING_ENV=staging` must never
    /// silently relax production security checks.
    pub fn try_parse_env(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "production" | "prod" => Some(Environment::Production),
            "development" | "dev" => Some(Environment::Development),
            _ => None,
        }
    }

    /// Parse with a development default. Prefer [`Self::try_parse_env`] where the
    /// value comes from an operator-supplied variable.
    pub fn parse_env(s: &str) -> Self {
        Self::try_parse_env(s).unwrap_or(Environment::Development)
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Environment::Development => "development",
            Environment::Production => "production",
        }
    }

    /// Mock provider is only ever available in development.
    pub fn allow_mock(&self) -> bool {
        *self == Environment::Development
    }
}

/// Defaults applied to every newly registered account.
///
/// Trial/daily request counts and the per-user output cap are retired: credit
/// balances are the only spend control, so only the concurrency cap and the
/// default model remain configurable here.
#[derive(Debug, Clone)]
pub struct TrialDefaults {
    pub max_concurrent_generations: i64,
    pub default_model: String,
}

impl TrialDefaults {
    pub fn load() -> Self {
        TrialDefaults {
            max_concurrent_generations: env_int("SING_TRIAL_MAX_CONCURRENT", 3),
            default_model: env::var("SING_TRIAL_DEFAULT_MODEL")
                .unwrap_or_else(|_| "logfare/auto".to_string()),
        }
    }
}

/// Database configuration.
#[derive(Debug, Clone)]
pub struct DatabaseConfig {
    pub url: String,
}

/// Email configuration.
#[derive(Clone, Default)]
pub struct EmailConfig {
    /// Whether email delivery is enabled at all.
    pub enabled: bool,
    pub smtp_host: String,
    pub smtp_port: u16,
    pub smtp_username: String,
    pub smtp_password: String,
    pub from_address: String,
}

impl std::fmt::Debug for EmailConfig {
    /// Redacts the password so the config can be logged without leaking secrets.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EmailConfig")
            .field("enabled", &self.enabled)
            .field("smtp_host", &self.smtp_host)
            .field("smtp_port", &self.smtp_port)
            .field("smtp_username", &self.smtp_username)
            .field("smtp_password", &redacted(&self.smtp_password))
            .field("from_address", &self.from_address)
            .finish()
    }
}

/// A `"<redacted>"` marker for a non-empty secret, or `""` when unset.
fn redacted(secret: &str) -> &'static str {
    if secret.is_empty() {
        "<unset>"
    } else {
        "<redacted>"
    }
}

impl EmailConfig {
    pub fn from_env() -> Self {
        let enabled = env_bool("SING_SMTP_ENABLED", false);
        EmailConfig {
            enabled,
            smtp_host: env::var("SING_SMTP_HOST").unwrap_or_default(),
            smtp_port: env_uint("SING_SMTP_PORT", 587) as u16,
            smtp_username: env::var("SING_SMTP_USERNAME").unwrap_or_default(),
            smtp_password: env::var("SING_SMTP_PASSWORD").unwrap_or_default(),
            from_address: env::var("SING_SMTP_FROM").unwrap_or_default(),
        }
    }
}

/// Logfare developer-only, API-key inference configuration.
///
/// This is a single API key for **owner-authorized private development testing**
/// only. It is never a shared credential for all users: the provider is only
/// active for the one owner, and multi-user production integration stays
/// disabled until an approved per-user authorization method exists.
#[derive(Clone, Default)]
pub struct LogfareConfig {
    /// The owner's Bearer API key. `None` means the integration is off.
    pub api_key: Option<String>,
    /// Base URL, e.g. `https://logfare.ai/v1`.
    pub base_url: String,
    /// The model sent to the upstream API.
    pub default_model: String,
}

impl std::fmt::Debug for LogfareConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LogfareConfig")
            .field(
                "api_key",
                &self.api_key.as_deref().map(redacted).unwrap_or("<unset>"),
            )
            .field("base_url", &self.base_url)
            .field("default_model", &self.default_model)
            .finish()
    }
}

impl LogfareConfig {
    pub fn from_env() -> Self {
        let api_key = env::var("LOGFARE_API_KEY")
            .ok()
            .filter(|k| !k.trim().is_empty());
        LogfareConfig {
            api_key,
            base_url: env::var("LOGFARE_BASE_URL")
                .unwrap_or_else(|_| "https://logfare.ai/v1".to_string())
                .trim_end_matches('/')
                .to_string(),
            default_model: env::var("LOGFARE_DEFAULT_MODEL")
                .unwrap_or_else(|_| "logfare/auto".to_string()),
        }
    }
}

/// FreeInference developer-only, API-key inference configuration — mirrors the
/// Logfare setup. A single owner key activates the provider; it is never a shared
/// credential and multi-user production use stays disabled.
#[derive(Clone, Default)]
pub struct FreeInferenceConfig {
    /// The owner's Bearer API key. `None` means the integration is off.
    pub api_key: Option<String>,
    /// Base URL, e.g. `https://freeinference.org/v1`.
    pub base_url: String,
    /// The model sent to the upstream API.
    pub default_model: String,
}

impl FreeInferenceConfig {
    pub fn from_env() -> Self {
        let api_key = env::var("FREEINFERENCE_API_KEY")
            .ok()
            .filter(|k| !k.trim().is_empty());
        FreeInferenceConfig {
            api_key,
            base_url: env::var("FREEINFERENCE_BASE_URL")
                .unwrap_or_else(|_| "https://freeinference.org/v1".to_string())
                .trim_end_matches('/')
                .to_string(),
            default_model: env::var("FREEINFERENCE_DEFAULT_MODEL")
                .unwrap_or_else(|_| "freeinference/auto".to_string()),
        }
    }
}

impl std::fmt::Debug for FreeInferenceConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FreeInferenceConfig")
            .field(
                "api_key",
                &self.api_key.as_deref().map(redacted).unwrap_or("<unset>"),
            )
            .field("base_url", &self.base_url)
            .field("default_model", &self.default_model)
            .finish()
    }
}

/// Tavily web-search configuration (used only by the `web_search` tool).
#[derive(Clone, Default)]
pub struct TavilyConfig {
    /// The Tavily API key. `None` = tool unavailable.
    pub api_key: Option<String>,
    pub base_url: String,
    /// Monthly credit budget applied across all users (guards against exhaustion).
    pub global_credit_limit: u64,
    /// Per-user credit budget (resets with usage accounting).
    pub per_user_credit_limit: u64,
    /// How long a cached result is reused (seconds). Longer = fewer credits.
    pub cache_ttl_seconds: u64,
    /// When true, an exhausted budget still allows CACHED results (never a new
    /// paid call). When false, the tool is fully unavailable once exhausted.
    pub allow_cache_when_exhausted: bool,
}

impl TavilyConfig {
    pub fn from_env() -> Self {
        let api_key = env::var("TAVILY_API_KEY")
            .ok()
            .filter(|k| !k.trim().is_empty());
        TavilyConfig {
            api_key,
            base_url: env::var("TAVILY_BASE_URL")
                .unwrap_or_else(|_| "https://api.tavily.com".to_string())
                .trim_end_matches('/')
                .to_string(),
            global_credit_limit: env_uint("TAVILY_GLOBAL_CREDIT_LIMIT", 1000),
            per_user_credit_limit: env_uint("TAVILY_PER_USER_CREDIT_LIMIT", 50),
            cache_ttl_seconds: env_uint("TAVILY_CACHE_TTL_SECONDS", 300),
            allow_cache_when_exhausted: env_bool("TAVILY_ALLOW_CACHE_WHEN_EXHAUSTED", true),
        }
    }
}

impl std::fmt::Debug for TavilyConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TavilyConfig")
            .field(
                "api_key",
                &self.api_key.as_deref().map(redacted).unwrap_or("<unset>"),
            )
            .field("base_url", &self.base_url)
            .field("global_credit_limit", &self.global_credit_limit)
            .field("per_user_credit_limit", &self.per_user_credit_limit)
            .field("cache_ttl_seconds", &self.cache_ttl_seconds)
            .field(
                "allow_cache_when_exhausted",
                &self.allow_cache_when_exhausted,
            )
            .finish()
    }
}

/// The full application configuration.
#[derive(Clone)]
pub struct Config {
    pub environment: Environment,
    pub bind_addr: std::net::SocketAddr,
    pub database: DatabaseConfig,
    pub trial: TrialDefaults,
    pub session_ttl: time::Duration,
    pub allowed_origins: Vec<String>,
    pub app_base_url: String,
    pub google_oauth: GoogleOAuthConfig,
    pub email: EmailConfig,
    /// Logfare developer-only API-key inference config.
    pub logfare: LogfareConfig,
    /// FreeInference developer-only API-key inference config.
    pub freeinference: FreeInferenceConfig,
    /// Tavily web-search tool config.
    pub tavily: TavilyConfig,
    /// Master key for encrypting provider credentials (hex-encoded, 32 bytes).
    pub credential_master_key: Option<[u8; 32]>,
    /// Request-body size limit in bytes.
    pub max_body_bytes: u64,
    /// Outbound provider request timeout.
    pub provider_timeout: std::time::Duration,
    /// In-memory upload limits (attachments held in RAM for one turn only).
    pub upload: UploadConfig,

    // ---- Automatic benchmarker (auto routing) ----
    /// Enable the probe scheduler. Off by default — admins flip this after probing.
    pub auto_probe_enabled: bool,
    /// Interval between automatic probe ticks. Each tick sends one rotating probe
    /// prompt to every enabled chat model, so a model is re-measured every
    /// `PROBES.len()` intervals without a burst of calls. Default 10 minutes.
    pub auto_probe_interval_secs: i64,
}

impl std::fmt::Debug for Config {
    /// Redacts secret material (the credential master key) so this struct can be
    /// logged safely; nested config structs redact their own secrets.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Config")
            .field("environment", &self.environment)
            .field("bind_addr", &self.bind_addr)
            .field("database", &self.database)
            .field("trial", &self.trial)
            .field("session_ttl", &self.session_ttl)
            .field("allowed_origins", &self.allowed_origins)
            .field("app_base_url", &self.app_base_url)
            .field("google_oauth", &self.google_oauth)
            .field("email", &self.email)
            .field("logfare", &self.logfare)
            .field("freeinference", &self.freeinference)
            .field("tavily", &self.tavily)
            .field(
                "credential_master_key",
                &if self.credential_master_key.is_some() {
                    "<redacted>"
                } else {
                    "<unset>"
                },
            )
            .field("max_body_bytes", &self.max_body_bytes)
            .field("provider_timeout", &self.provider_timeout)
            .field("upload", &self.upload)
            .field("auto_probe_enabled", &self.auto_probe_enabled)
            .field("auto_probe_interval_secs", &self.auto_probe_interval_secs)
            .finish()
    }
}

#[derive(Clone)]
pub struct GoogleOAuthConfig {
    pub client_id: Option<String>,
    pub client_secret: Option<String>,
    pub redirect_uri: Option<String>,
}

impl GoogleOAuthConfig {
    fn from_env() -> Self {
        Self {
            client_id: env::var("SING_GOOGLE_CLIENT_ID")
                .ok()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty()),
            client_secret: env::var("SING_GOOGLE_CLIENT_SECRET")
                .ok()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty()),
            redirect_uri: env::var("SING_GOOGLE_REDIRECT_URI")
                .ok()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty()),
        }
    }

    pub fn is_configured(&self) -> bool {
        self.client_id.is_some() && self.client_secret.is_some() && self.redirect_uri.is_some()
    }
}

impl std::fmt::Debug for GoogleOAuthConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GoogleOAuthConfig")
            .field("client_id", &self.client_id)
            .field(
                "client_secret",
                &self.client_secret.as_ref().map(|_| "<redacted>"),
            )
            .field("redirect_uri", &self.redirect_uri)
            .finish()
    }
}

/// Bounded, in-memory-only upload limits. Nothing here is ever persisted.
#[derive(Debug, Clone, Copy)]
pub struct UploadConfig {
    /// Maximum bytes in a single attachment.
    pub max_per_file_bytes: u64,
    /// Maximum total bytes across all attachments in one request.
    pub max_total_bytes: u64,
    /// Maximum number of attachment files per request.
    pub max_files: usize,
    /// Maximum concurrent in-flight uploads (bounded memory).
    pub max_concurrent_uploads: usize,
}

impl UploadConfig {
    pub fn from_env() -> Self {
        UploadConfig {
            // Raised from 15 MB → 50 MB per file so users can attach larger
            // documents, code files, PDFs and media without hitting the cap.
            max_per_file_bytes: env_uint("SING_UPLOAD_MAX_FILE", 50 * 1024 * 1024),
            // Total budget across all attachments in one message. Raised to
            // 200 MB so ten 20 MB files (or a mix of larger files) can be sent
            // together while still bounding total per-turn memory.
            max_total_bytes: env_uint("SING_UPLOAD_MAX_TOTAL", 200 * 1024 * 1024),
            max_files: env_int("SING_UPLOAD_MAX_FILES", 10) as usize,
            max_concurrent_uploads: env_int("SING_UPLOAD_MAX_CONCURRENT", 8) as usize,
        }
    }
}

fn env_bool(key: &str, default: bool) -> bool {
    match env::var(key) {
        Ok(v) => match v.to_ascii_lowercase().as_str() {
            "1" | "true" | "yes" | "on" => true,
            "0" | "false" | "no" | "off" => false,
            _ => default,
        },
        Err(_) => default,
    }
}

fn env_int(key: &str, default: i64) -> i64 {
    env::var(key)
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

fn env_uint(key: &str, default: u64) -> u64 {
    env::var(key)
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

impl Config {
    pub fn load() -> Self {
        load_and_report_env();
        Config::from_env()
    }

    /// Build configuration strictly from environment variables (which may have
    /// been populated from a `.env` file by [`load_and_report_env`]).
    ///
    /// Panics with a helpful message for missing production-required settings so
    /// failures are loud rather than a silent misconfiguration.
    pub fn from_env() -> Self {
        let raw_env = env::var("SING_ENV")
            .or_else(|_| env::var("ENVIRONMENT")) // common CI var
            // Debug builds default to development; release builds require an
            // explicit value so a production deploy can never silently boot in the
            // relaxed development mode by forgetting to set SING_ENV.
            .unwrap_or_else(|_| {
                if cfg!(debug_assertions) {
                    "development".to_string()
                } else {
                    panic!(
                        "SING_ENV must be explicitly set to 'production' (or 'development') in a \
                         release build; it is unset. Refusing to guess."
                    )
                }
            });
        let environment = Environment::try_parse_env(&raw_env).unwrap_or_else(|| {
            panic!(
                "SING_ENV='{raw_env}' is not recognized. Use 'production' or 'development' \
                 (unrecognized values are rejected so a typo cannot quietly disable production \
                 security checks)."
            )
        });

        let bind_addr: std::net::SocketAddr = env::var("SING_BIND_ADDR")
            .unwrap_or_else(|_| "127.0.0.1:8080".to_string())
            .parse()
            .unwrap_or_else(|_| {
                "127.0.0.1:8080"
                    .parse()
                    .expect("invalid default bind address")
            });

        let database_url = env::var("DATABASE_URL").unwrap_or_else(|_| {
            let data_dir = env::var("SING_DATA_DIR").unwrap_or_else(|_| "./data".to_string());
            // sqlx file URLs look like sqlite:path
            format!("sqlite:{data_dir}/sing-ai.db")
        });

        let allowed_origins: Vec<String> = env::var("SING_ALLOWED_ORIGINS")
            .unwrap_or_else(|_| {
                // Includes BOTH http:// and https:// tauri.localhost: Tauri v2 on
                // Windows serves the webview from https://tauri.localhost, while
                // other platforms use http://tauri.localhost / tauri://localhost.
                "http://localhost:5173,http://127.0.0.1:5173,http://localhost:1420,http://127.0.0.1:1420,http://tauri.localhost,https://tauri.localhost,tauri://localhost"
                    .to_string()
            })
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();

        let app_base_url = env::var("SING_APP_BASE_URL")
            .unwrap_or_else(|_| "https://ai.singdevelopments.com".to_string());

        let google_oauth = GoogleOAuthConfig::from_env();
        let credential_master_key = env::var("SING_CREDENTIAL_MASTER_KEY")
            .ok()
            .and_then(|hex| decode_hex_key(&hex));

        // Body limit must fit the base64-expanded form of a full attachment batch
        // (a 200 MiB decoded total → ~267 MiB of base64) plus the conversation
        // context. The decoded total is still bounded by `SING_UPLOAD_MAX_TOTAL`.
        let max_body_bytes = env_uint("SING_MAX_BODY_BYTES", 300 * 1024 * 1024);

        // Fail fast on clearly broken values before the server binds.
        if credential_master_key
            .as_ref()
            .is_some_and(|k| k.len() != 32)
        {
            panic!(
                "SING_CREDENTIAL_MASTER_KEY must be exactly 64 hex characters (32 bytes); \
                 a different-length key was provided"
            );
        }
        if allowed_origins.is_empty() {
            panic!("SING_ALLOWED_ORIGINS must contain at least one origin");
        }
        if max_body_bytes == 0 {
            panic!("SING_MAX_BODY_BYTES must be greater than 0");
        }

        let config = Config {
            environment,
            bind_addr,
            database: DatabaseConfig { url: database_url },
            trial: TrialDefaults::load(),
            session_ttl: time::Duration::days(30),
            allowed_origins,
            app_base_url,
            google_oauth,
            email: EmailConfig::from_env(),
            logfare: LogfareConfig::from_env(),
            freeinference: FreeInferenceConfig::from_env(),
            tavily: TavilyConfig::from_env(),
            credential_master_key,
            max_body_bytes,
            provider_timeout: std::time::Duration::from_secs(env_uint(
                "SING_PROVIDER_TIMEOUT",
                120,
            )),
            upload: UploadConfig::from_env(),
            auto_probe_enabled: env_bool("SING_AUTO_PROBE_ENABLED", false),
            auto_probe_interval_secs: env_int("SING_AUTO_PROBE_INTERVAL_SECS", 10 * 60),
        };

        if let Err(e) = config.validate() {
            tracing::error!(%e, "invalid configuration");
            panic!("invalid configuration:\n{e}");
        }

        config
    }

    /// Validate production-critical invariants and return a helpful error.
    fn validate(&self) -> Result<(), String> {
        let google_fields = [
            self.google_oauth.client_id.is_some(),
            self.google_oauth.client_secret.is_some(),
            self.google_oauth.redirect_uri.is_some(),
        ];
        if google_fields.iter().any(|set| *set) && !google_fields.iter().all(|set| *set) {
            return Err("SING_GOOGLE_CLIENT_ID, SING_GOOGLE_CLIENT_SECRET, and \
                 SING_GOOGLE_REDIRECT_URI must be configured together."
                .to_string());
        }
        if let Some(uri) = self.google_oauth.redirect_uri.as_deref() {
            let parsed = url::Url::parse(uri)
                .map_err(|_| "SING_GOOGLE_REDIRECT_URI must be an absolute URL.".to_string())?;
            if parsed.path() != "/api/auth/google/callback"
                || parsed.query().is_some()
                || parsed.fragment().is_some()
            {
                return Err("SING_GOOGLE_REDIRECT_URI must point directly to \
                     /api/auth/google/callback without a query or fragment."
                    .to_string());
            }
            if self.environment == Environment::Production && parsed.scheme() != "https" {
                return Err("SING_GOOGLE_REDIRECT_URI must use HTTPS in production.".to_string());
            }
        }
        if self.environment != Environment::Production {
            return Ok(());
        }
        // A master key is required in production to encrypt provider credentials.
        if self.credential_master_key.is_none() {
            return Err("SING_CREDENTIAL_MASTER_KEY is required in production.\n\
                 Generate one with:   openssl rand -hex 32\n\
                 and set it in the systemd EnvironmentFile (never committed to the repo)."
                .to_string());
        }
        if env::var("SING_ALLOW_MOCK").as_deref() == Ok("true") {
            return Err(
                "SING_ALLOW_MOCK is set, but the mock provider is development-only and must \
                 never be enabled in production."
                    .to_string(),
            );
        }
        // Logfare API-key inference is development-only (owner private testing).
        // Refuse it in production so it can never become shared-key inference.
        if self.logfare.api_key.is_some() {
            return Err(
                "LOGFARE_API_KEY is set, but Logfare API-key inference is development-only and \
                 is not permitted in production. Multi-user production integration is disabled \
                 until an approved per-user authorization method or provider agreement exists."
                    .to_string(),
            );
        }
        if self.freeinference.api_key.is_some() {
            return Err(
                "FREEINFERENCE_API_KEY is set, but FreeInference API-key inference is \
                 development-only and is not permitted in production. Multi-user production \
                 integration is disabled until an approved per-user authorization method or \
                 provider agreement exists."
                    .to_string(),
            );
        }
        Ok(())
    }
}

/// Locate and load the development `.env` file, if present, so the process
/// environment is populated before config is read.
///
/// Looks in `backend/.env` (relative to the crate) and then the current working
/// directory's `.env`. Real process environment variables always win over values
/// in the file (dotenvy never overrides existing vars).
///
/// In production this is a no-op: secrets are supplied via systemd
/// `EnvironmentFile`, not a dotenv file.
fn load_and_report_env() {
    // Honour an explicit override for where the env file lives.
    let explicit = env::var("SING_ENV_FILE").ok();

    let candidates: Vec<PathBuf> = if let Some(p) = explicit {
        vec![PathBuf::from(p)]
    } else {
        // Prefer the crate's own directory so tests and the admin CLI always
        // pick up backend/.env regardless of the current working directory.
        let crate_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        vec![crate_root.join(".env"), PathBuf::from(".env")]
    };

    for path in candidates {
        if path.is_file() {
            match dotenvy::from_path(&path) {
                Ok(_) => {
                    tracing::debug!(?path, "loaded environment file");
                    return;
                }
                Err(e) => {
                    tracing::warn!(?path, error = %e, "failed to read environment file");
                }
            }
        }
    }
    tracing::debug!("no environment file loaded (using process environment)");
}

/// Decode a 64-character hex string into a 32-byte key.
fn decode_hex_key(s: &str) -> Option<[u8; 32]> {
    if s.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, byte) in out.iter_mut().enumerate() {
        let hex = &s[i * 2..i * 2 + 2];
        *byte = u8::from_str_radix(hex, 16).ok()?;
    }
    Some(out)
}

/// Load the development `.env` file into the process environment.
///
/// Called by non-server binaries (e.g. the admin CLI) before they build config.
/// Note that [`Config::load`] already invokes this internally; this is provided
/// for callers that need the environment populated before doing independent work.
pub fn load_env_for_any_bin() {
    load_and_report_env();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_hex_key_accepts_64_hex_chars() {
        let s: String = "ab".repeat(32);
        let key = decode_hex_key(&s).expect("should decode 64 hex chars");
        assert_eq!(key.len(), 32);
        assert_eq!(key[0], 0xab);
    }

    #[test]
    fn decode_hex_key_rejects_bad_input() {
        assert!(decode_hex_key("").is_none());
        assert!(decode_hex_key("abc").is_none()); // not 64 chars
        assert!(decode_hex_key(&"zz".repeat(32)).is_none()); // not hex
    }

    #[test]
    fn production_validation_requires_master_key() {
        // A development config passes validation without a key.
        let mut cfg = Config::load();
        cfg.environment = Environment::Development;
        assert!(cfg.validate().is_ok(), "dev config should validate");

        // Production without a master key fails with guidance.
        cfg.environment = Environment::Production;
        cfg.credential_master_key = None;
        let err = cfg
            .validate()
            .expect_err("production requires a master key");
        assert!(
            err.contains("SING_CREDENTIAL_MASTER_KEY"),
            "should name the key"
        );
        assert!(
            err.contains("openssl rand -hex 32"),
            "should suggest generation"
        );
    }

    #[test]
    fn google_oauth_requires_a_complete_configuration_and_exact_callback_path() {
        let mut config = Config::load();
        config.environment = Environment::Development;
        config.google_oauth = GoogleOAuthConfig {
            client_id: Some("client-id".to_string()),
            client_secret: None,
            redirect_uri: None,
        };
        assert!(config
            .validate()
            .unwrap_err()
            .contains("must be configured together"));

        config.google_oauth.client_secret = Some("client-secret".to_string());
        config.google_oauth.redirect_uri =
            Some("http://localhost:8080/not-the-callback".to_string());
        assert!(config
            .validate()
            .unwrap_err()
            .contains("must point directly"));

        config.google_oauth.redirect_uri =
            Some("http://localhost:8080/api/auth/google/callback".to_string());
        assert!(config.validate().is_ok());
    }

    #[test]
    fn environment_parsing_is_strict() {
        // Explicit spellings parse both ways (case/whitespace tolerant).
        assert_eq!(
            Environment::try_parse_env("production"),
            Some(Environment::Production)
        );
        assert_eq!(
            Environment::try_parse_env("  PROD "),
            Some(Environment::Production)
        );
        assert_eq!(
            Environment::try_parse_env("development"),
            Some(Environment::Development)
        );
        assert_eq!(
            Environment::try_parse_env("dev"),
            Some(Environment::Development)
        );
        // Unknown / typo'd values are rejected (fail closed), not silently treated
        // as development.
        assert_eq!(Environment::try_parse_env("staging"), None);
        assert_eq!(Environment::try_parse_env("live"), None);
        assert_eq!(Environment::try_parse_env(""), None);
    }

    #[test]
    fn dotenv_file_values_load_into_environment() {
        // Write a temp .env and ensure load_env_for_any_bin reads it.
        let dir = std::env::temp_dir().join(format!("singai-env-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(".env");
        std::fs::write(&path, "SING_TEST_FLAG=hello_from_file\n").unwrap();

        std::env::remove_var("SING_TEST_FLAG");
        // Point the loader at our file and run it.
        let saved = std::env::var_os("SING_ENV_FILE");
        std::env::set_var("SING_ENV_FILE", &path);
        load_env_for_any_bin();
        match saved {
            Some(value) => std::env::set_var("SING_ENV_FILE", value),
            None => std::env::remove_var("SING_ENV_FILE"),
        }

        assert_eq!(
            std::env::var("SING_TEST_FLAG").as_deref(),
            Ok("hello_from_file")
        );

        // Clean up.
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_dir_all(&dir);
        std::env::remove_var("SING_TEST_FLAG");
    }
}
