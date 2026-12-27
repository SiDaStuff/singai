//! Fetch the installer's directory in the background so no HTTP handler
//! waits on GitHub and outages retain the last known good release in SQLite.

use super::{ReleasesConfig, GITHUB_CACHE_KEY};
use anyhow::{ensure, Result};
use sqlx::SqlitePool;
use std::{collections::HashSet, time::Duration};

const MANIFEST: &str =
    "https://github.com/SiDaStuff/singai/releases/latest/download/downloads.json";
const MAX_BYTES: usize = 128 * 1024;

pub(crate) fn spawn_sync(db: SqlitePool) {
    tokio::spawn(async move {
        let mut timer = tokio::time::interval(Duration::from_secs(300));
        timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            timer.tick().await;
            if let Err(error) = refresh(&db).await {
                tracing::warn!(%error, "Workspace download refresh failed, retaining saved links");
            }
        }
    });
}

async fn refresh(db: &SqlitePool) -> Result<()> {
    let client = reqwest::Client::builder()
        .https_only(true)
        .user_agent("SingAI-Workspace-Downloads")
        .timeout(Duration::from_secs(15))
        .build()?;
    let mut response = client
        .get(MANIFEST)
        .send()
        .await
        .map_err(reqwest::Error::without_url)?;
    // The first stable release containing downloads.json may still be pending.
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(());
    }
    ensure!(
        response.status().is_success(),
        "GitHub returned {}",
        response.status()
    );
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(reqwest::Error::without_url)?
    {
        ensure!(
            bytes.len() + chunk.len() <= MAX_BYTES,
            "Oversize release manifest"
        );
        bytes.extend_from_slice(&chunk);
    }
    cache_manifest(db, &bytes).await
}

async fn cache_manifest(db: &SqlitePool, bytes: &[u8]) -> Result<()> {
    let incoming: ReleasesConfig = serde_json::from_slice(bytes)?;
    validate(&incoming)?;
    let previous = ReleasesConfig::read(db, GITHUB_CACHE_KEY).await?;
    if version(&incoming.latest_version) < version(&previous.latest_version) {
        return Ok(());
    }
    let updated = merge(previous.clone(), incoming);
    if updated != previous {
        updated.save(db, GITHUB_CACHE_KEY).await?;
        tracing::info!(version = %updated.latest_version, "Refreshed Workspace download links");
    }
    Ok(())
}

fn version(value: &str) -> Option<[u32; 3]> {
    let mut numbers = value.strip_prefix('v').unwrap_or(value).split('.');
    let mut parsed = [0; 3];
    for number in &mut parsed {
        let part = numbers.next()?;
        *number = part.parse().ok()?;
        if number.to_string() != part {
            return None;
        }
    }
    numbers.next().is_none().then_some(parsed)
}

// Only accept direct installer links in the expected repository and stable tag.
// Reject a bad document wholesale so invalid links cannot replace good ones.
fn validate(cfg: &ReleasesConfig) -> Result<()> {
    let v = &cfg.latest_version;
    ensure!(
        version(v).is_some() && !v.starts_with('v'),
        "Invalid stable version"
    );
    ensure!(!cfg.platforms.is_empty(), "Missing release platforms");
    let mut platforms = HashSet::new();
    for row in &cfg.platforms {
        let platform = row.platform.as_str();
        ensure!(
            row.enabled && row.version == *v && platforms.insert(platform),
            "Invalid platform entry"
        );
        let (archs, suffix): (&[&str], &str) = match platform {
            "windows" => (&["x64", "arm64", "x86"], "-setup.exe"),
            "macos" => (&["x64", "arm64"], ".dmg"),
            "linux" => (&["x64", "arm64"], ".AppImage"),
            "android" => (&["arm64", "armv7", "x86", "x86_64"], ".apk"),
            _ => anyhow::bail!("Unknown release platform"),
        };
        let installer = |arch: &str| {
            format!("https://github.com/SiDaStuff/singai/releases/download/v{v}/Workspace-{v}-{platform}-{arch}{suffix}")
        };
        if row.url.is_empty() {
            ensure!(!row.architectures.is_empty(), "No installer links");
        } else {
            ensure!(
                archs.iter().any(|arch| row.url == installer(arch)),
                "Invalid installer URL"
            );
        }
        let mut seen = HashSet::new();
        for file in &row.architectures {
            ensure!(
                archs.contains(&file.arch.as_str())
                    && seen.insert(&file.arch)
                    && file.url == installer(&file.arch),
                "Invalid architecture link"
            );
        }
    }
    Ok(())
}

/// Retain platforms omitted from partial releases. Administrator edits win for
/// the same or newer version, and hiding a platform survives future releases.
pub(super) fn merge(mut saved: ReleasesConfig, incoming: ReleasesConfig) -> ReleasesConfig {
    if version(&incoming.latest_version) > version(&saved.latest_version) {
        saved.latest_version = incoming.latest_version;
        saved.notes = incoming.notes;
    }
    for mut next in incoming.platforms {
        match saved
            .platforms
            .iter_mut()
            .find(|p| p.platform == next.platform)
        {
            Some(old) if version(&next.version) > version(&old.version) => {
                next.enabled = old.enabled;
                *old = next;
            }
            Some(_) => {}
            None => saved.platforms.push(next),
        }
    }
    saved.platforms.sort_by(|a, b| a.platform.cmp(&b.platform));
    saved
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::routes::releases::RELEASES_CONFIG_KEY;
    use serde_json::json;

    fn feed(v: &str, platform: &str, suffix: &str) -> ReleasesConfig {
        let url = format!("https://github.com/SiDaStuff/singai/releases/download/v{v}/Workspace-{v}-{platform}-x64{suffix}");
        serde_json::from_value(json!({
            "latest_version": v, "notes": "Bug fixes",
            "platforms": [{"platform":platform,"version":v,"architectures":[{"arch":"x64","url":url}]}]
        })).unwrap()
    }

    #[test]
    fn requires_stable_assets_from_the_right_release_and_architecture() {
        let cfg = feed("0.1.4", "windows", "-setup.exe");
        validate(&cfg).unwrap();
        for v in ["0.1.4-beta.1", "0.1", "v0.1.4", "0.1.04", "0..4"] {
            assert!(validate(&feed(v, "windows", "-setup.exe")).is_err());
        }
        for (from, to) in [
            ("github.com", "example.org"),
            ("singai", "other"),
            ("0.1.4", "0.1.5"),
            ("x64", "arm64"),
            (".exe", ".exe.sig"),
        ] {
            let mut bad = cfg.clone();
            let link = &mut bad.platforms[0].architectures[0];
            link.url = link.url.replace(from, to);
            assert!(validate(&bad).is_err());
        }
    }

    #[tokio::test]
    async fn partial_releases_keep_last_good_links_and_respect_admin_edits() {
        let db = crate::database::init("sqlite::memory:").await.unwrap();
        crate::database::run_migrations(&db).await.unwrap();
        let mac = feed("0.1.9", "macos", ".dmg");
        let win = feed("0.1.10", "windows", "-setup.exe");
        for release in [&mac, &win, &mac] {
            cache_manifest(&db, &serde_json::to_vec(release).unwrap())
                .await
                .unwrap();
        }
        assert!(cache_manifest(&db, b"broken").await.is_err());
        let mut admin = ReleasesConfig::load(&db).await.unwrap();
        assert_eq!(admin.latest_version, "0.1.10");
        assert_eq!(admin.platforms[0], mac.platforms[0]);
        assert_eq!(admin.platforms[1], win.platforms[0]);
        admin.platforms[0].enabled = false;
        admin.platforms[1].architectures[0].url = "https://example.org/custom.exe".into();
        admin.notes = "Custom notes".into();
        admin.save(&db, RELEASES_CONFIG_KEY).await.unwrap();
        assert_eq!(ReleasesConfig::load(&db).await.unwrap(), admin);
        let newer = feed("0.1.11", "macos", ".dmg");
        cache_manifest(&db, &serde_json::to_vec(&newer).unwrap())
            .await
            .unwrap();
        let updated = ReleasesConfig::load(&db).await.unwrap();
        assert_eq!(updated.latest_version, "0.1.11");
        assert_eq!(updated.platforms[0].version, "0.1.11");
        assert!(!updated.platforms[0].enabled);
        assert_eq!(updated.platforms[1], admin.platforms[1]);
        assert_eq!(
            ReleasesConfig::read(&db, RELEASES_CONFIG_KEY)
                .await
                .unwrap(),
            admin
        );
    }
}
