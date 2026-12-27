//! Check the pinned GitHub asset for the ABI of the installed Workspace process.
use crate::updates::RELEASES;
use semver::Version;
use serde_json::Value;

pub struct Update {
    pub version: Version,
    pub notes: String,
    pub url: String,
    pub sha256: String,
}

pub fn select(data: &Value, installed: &Version, arch: &str) -> Result<Option<Update>, String> {
    let version = Version::parse(data["version"].as_str().unwrap_or_default())
        .map_err(|_| "Invalid release version.")?;
    if version <= *installed || !version.pre.is_empty() || !version.build.is_empty() {
        return Ok(None);
    }
    let (target, suffix) = match arch {
        "aarch64" => ("android-aarch64", "arm64"),
        "arm" => ("android-armv7", "armv7"),
        "x86" => ("android-i686", "x86"),
        "x86_64" => ("android-x86_64", "x86_64"),
        _ => return Err("Unsupported Android architecture.".into()),
    };
    let asset = &data["platforms"][target];
    if asset.is_null() {
        return Ok(None);
    }
    let url = format!("{RELEASES}/download/v{version}/Workspace-{version}-android-{suffix}.apk");
    let digest = asset["sha256"].as_str().unwrap_or_default();
    if asset["url"] != url
        || digest.len() != 64
        || !digest.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err("The Android update details could not be verified.".into());
    }
    Ok(Some(Update {
        version,
        notes: data["notes"].as_str().unwrap_or_default().to_owned(),
        url,
        sha256: digest.to_ascii_lowercase(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn release(target: &str, suffix: &str) -> Value {
        json!({
            "version": "0.1.10", "notes": "Notes",
            "platforms": { target: {
                "url": format!("{RELEASES}/download/v0.1.10/Workspace-0.1.10-android-{suffix}.apk"),
                "sha256": "AB".repeat(32),
            }},
        })
    }

    #[test]
    fn matches_each_split_apk_to_the_installed_architecture() {
        for (arch, target, suffix) in [
            ("aarch64", "android-aarch64", "arm64"),
            ("arm", "android-armv7", "armv7"),
            ("x86", "android-i686", "x86"),
            ("x86_64", "android-x86_64", "x86_64"),
        ] {
            let feed = release(target, suffix);
            let update = select(&feed, &Version::new(0, 1, 9), arch)
                .unwrap()
                .unwrap();
            assert_eq!(update.version, Version::new(0, 1, 10));
            assert_eq!(update.notes, "Notes");
            assert_eq!(update.sha256, "ab".repeat(32));
            assert!(update.url.ends_with(&format!("-{suffix}.apk")));
        }
    }

    #[test]
    fn skips_missing_current_and_older_releases() {
        let feed = release("android-aarch64", "arm64");
        assert!(select(&feed, &Version::new(0, 1, 3), "x86_64")
            .unwrap()
            .is_none());
        for patch in [10, 11] {
            assert!(select(&feed, &Version::new(0, 1, patch), "aarch64")
                .unwrap()
                .is_none());
        }
    }

    #[test]
    fn rejects_unexpected_asset_urls_and_malformed_checksums() {
        let installed = Version::new(0, 1, 3);
        let mut feed = release("android-aarch64", "x86");
        assert!(select(&feed, &installed, "aarch64").is_err());
        feed["platforms"]["android-aarch64"]["url"] =
            json!("https://example.org/Workspace-0.1.10-android-arm64.apk");
        assert!(select(&feed, &installed, "aarch64").is_err());
        let mut feed = release("android-aarch64", "arm64");
        feed["platforms"]["android-aarch64"]["sha256"] = json!("X".repeat(64));
        assert!(select(&feed, &installed, "aarch64").is_err());
    }
}
