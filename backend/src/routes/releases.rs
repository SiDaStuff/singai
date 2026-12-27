//! App release / download metadata.
//!
//! The public download page and older Workspace clients read cached stable
//! GitHub releases merged with the administrator's per-platform overrides.

mod github;
pub(crate) use github::spawn_sync;

use axum::extract::State;
use axum::routing::get;
use axum::{Json, Router};
use serde::{Deserialize, Serialize};

use crate::auth::service::User;
use crate::errors::ApiError;
use crate::middleware::AuthUser;
use crate::AppState;

/// The `app_config` row key that holds the serialized releases document.
pub const RELEASES_CONFIG_KEY: &str = "workspace_releases";
const GITHUB_CACHE_KEY: &str = "workspace_releases_github";

/// One architecture variant of a platform build (e.g. x64 / arm64 / x86).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub struct ArchRelease {
    /// Architecture tag, e.g. "x64", "arm64", "x86", "armv7".
    pub arch: String,
    /// Direct HTTPS download URL for this architecture's installer.
    pub url: String,
    /// Optional per-arch note, e.g. "MSI installer · 64-bit".
    #[serde(default)]
    pub note: String,
}

/// A single platform's downloadable build.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub struct PlatformRelease {
    /// `windows`, `macos`, `linux`, `android`, ...
    pub platform: String,
    /// Human-facing version string, e.g. "0.2.0".
    pub version: String,
    /// Direct HTTPS download URL for this platform's installer. Legacy single
    /// link; still honored when `architectures` is empty. May be blank.
    #[serde(default)]
    pub url: String,
    /// Short human label, e.g. "Windows 10/11".
    #[serde(default)]
    pub label: String,
    /// Optional notes shown on the download page, e.g. "MSI installer".
    #[serde(default)]
    pub note: String,
    /// True when this platform is published and the button should be active.
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Per-architecture links (x64 / arm64 / x86 / …). May be empty — then the
    /// single `url` above is used. Each entry may be blank and is then skipped.
    #[serde(default)]
    pub architectures: Vec<ArchRelease>,
}

fn default_true() -> bool {
    true
}

/// The full releases document managed by admins.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub struct ReleasesConfig {
    /// Highest/current version across platforms, e.g. "0.2.0".
    #[serde(default)]
    pub latest_version: String,
    /// Optional release notes / changelog shown on the download page.
    #[serde(default)]
    pub notes: String,
    /// Per-platform builds.
    #[serde(default)]
    pub platforms: Vec<PlatformRelease>,
}

impl ReleasesConfig {
    async fn read(db: &sqlx::SqlitePool, key: &str) -> Result<Self, ApiError> {
        let raw = sqlx::query_scalar::<_, String>("SELECT value FROM app_config WHERE key = ?")
            .bind(key)
            .fetch_optional(db)
            .await?;
        Ok(raw
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default())
    }

    async fn load(db: &sqlx::SqlitePool) -> Result<Self, ApiError> {
        let manual = Self::read(db, RELEASES_CONFIG_KEY).await?;
        let cached = Self::read(db, GITHUB_CACHE_KEY).await?;
        Ok(github::merge(manual, cached))
    }

    async fn save(&self, db: &sqlx::SqlitePool, key: &str) -> Result<(), ApiError> {
        let json = serde_json::to_string(self).map_err(|_| ApiError::internal())?;
        sqlx::query(
            "INSERT INTO app_config (key, value, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        )
        .bind(key)
        .bind(&json)
        .bind(crate::auth::now_unix())
        .execute(db)
        .await
        .map_err(|_| ApiError::internal())?;
        Ok(())
    }
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/releases", get(public_releases))
        .route("/api/admin/releases", get(admin_get).patch(admin_set))
}

/// Public metadata: the website's download page and the desktop update check.
async fn public_releases(State(state): State<AppState>) -> Result<Json<ReleasesConfig>, ApiError> {
    Ok(Json(ReleasesConfig::load(&state.db).await?))
}

/// Admin: read the current releases document.
async fn admin_get(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<ReleasesConfig>, ApiError> {
    require_admin(&user)?;
    Ok(Json(ReleasesConfig::load(&state.db).await?))
}

/// Admin: replace the releases document.
async fn admin_set(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(body): Json<ReleasesConfig>,
) -> Result<Json<ReleasesConfig>, ApiError> {
    require_admin(&user)?;
    let cleaned = sanitize(&body);
    cleaned.save(&state.db, RELEASES_CONFIG_KEY).await?;
    crate::admin::audit::log(
        &state.db,
        user.id,
        "releases.updated",
        None,
        Some(&serde_json::json!({
            "latest_version": cleaned.latest_version,
            "platforms": cleaned.platforms.iter().map(|p| p.platform.clone()).collect::<Vec<_>>(),
        })),
    )
    .await
    .ok();
    Ok(Json(ReleasesConfig::load(&state.db).await?))
}

/// Trim/normalize input so we never persist junk.
fn sanitize(cfg: &ReleasesConfig) -> ReleasesConfig {
    let mut platforms: Vec<PlatformRelease> = cfg
        .platforms
        .iter()
        .filter(|p| !p.platform.trim().is_empty())
        .map(|p| PlatformRelease {
            platform: p.platform.trim().to_string(),
            version: p.version.trim().to_string(),
            url: p.url.trim().to_string(),
            label: p.label.trim().to_string(),
            note: p.note.trim().to_string(),
            enabled: p.enabled,
            // Drop blank-arch or blank-url rows; trim the rest.
            architectures: p
                .architectures
                .iter()
                .filter(|a| !a.arch.trim().is_empty())
                .map(|a| ArchRelease {
                    arch: a.arch.trim().to_string(),
                    url: a.url.trim().to_string(),
                    note: a.note.trim().to_string(),
                })
                .collect(),
        })
        .collect();
    platforms.sort_by(|a, b| a.platform.cmp(&b.platform));
    ReleasesConfig {
        latest_version: cfg.latest_version.trim().to_string(),
        notes: cfg.notes.trim().to_string(),
        platforms,
    }
}

fn require_admin(user: &User) -> Result<(), ApiError> {
    if user.role == "admin" {
        Ok(())
    } else {
        Err(ApiError::forbidden("admin access required"))
    }
}
