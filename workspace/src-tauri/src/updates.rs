//! Only native code chooses a release, fetches packages, or starts installers.
pub(crate) const RELEASES: &str = "https://github.com/SiDaStuff/singai/releases";

pub fn feed_urls(channel: &str) -> Result<Vec<String>, String> {
    let stable = format!("{RELEASES}/latest/download/latest.json");
    match channel {
        "stable" => Ok(vec![stable]),
        "beta" => Ok(vec![
            format!("{RELEASES}/download/workspace-beta/latest.json"),
            stable,
        ]),
        _ => Err("Unknown update channel".into()),
    }
}

#[cfg(desktop)]
pub mod desktop {
    use super::{feed_urls, RELEASES};
    use base64::{engine::general_purpose::STANDARD, Engine};
    use semver::Version;
    use serde::Serialize;
    use std::{
        fs,
        path::PathBuf,
        time::{Duration, Instant},
    };
    use tauri::{
        async_runtime::{spawn_blocking, Mutex},
        AppHandle, Emitter, Manager, State,
    };
    use tauri_plugin_updater::{Error, Update, UpdaterExt};

    const RETRY: &str = "Download again to replace the missing or damaged update.";
    const MAX_SIZE: u64 = 512 * 1024 * 1024;
    const BUSY: &str = "An update is already in progress.";
    const STALE: &str = "Check for updates again before continuing.";

    #[derive(Default)]
    pub struct PendingUpdate(Mutex<Option<Update>>);

    #[derive(Serialize)]
    pub struct Offer {
        version: String,
        notes: String,
        url: String,
        manual: bool,
    }

    #[derive(Clone, Copy, Serialize)]
    struct Progress {
        downloaded: u64,
        total: Option<u64>,
    }

    fn cache_path(app: &AppHandle) -> Result<PathBuf, String> {
        app.path()
            .app_cache_dir()
            .map(|dir| dir.join("workspace-updater/installer.bin"))
            .map_err(|_| "Workspace cannot access the update cache.".into())
    }

    fn expected_filename(target: &str, version: &str, deb: bool) -> Option<String> {
        let (platform, arch) = target.split_once('-')?;
        let arch = match arch {
            "x86_64" => "x64",
            "aarch64" => "arm64",
            "i686" => "x86",
            _ => return None,
        };
        let suffix = match platform {
            "windows" => format!("windows-{arch}-setup.exe"),
            "darwin" => format!("macos-{arch}.app.tar.gz"),
            "linux" if deb => format!("linux-{arch}.deb"),
            "linux" => format!("linux-{arch}.AppImage"),
            _ => return None,
        };
        Some(format!("Workspace-{version}-{suffix}"))
    }

    // The updater authenticates the trusted comment with the package. Binding its
    // filename too prevents swapping two valid signatures for different CPUs.
    fn matches_asset(url: &str, signature: &str, version: &str, name: &str) -> bool {
        if url != format!("{RELEASES}/download/v{version}/{name}") {
            return false;
        }
        STANDARD
            .decode(signature)
            .ok()
            .and_then(|s| String::from_utf8(s).ok())
            .is_some_and(|sig| {
                sig.lines()
                    .nth(2)
                    .and_then(|line| line.strip_prefix("trusted comment: "))
                    .is_some_and(|line| {
                        line.split('\t').find_map(|part| part.strip_prefix("file:")) == Some(name)
                    })
            })
    }

    #[tauri::command]
    pub async fn workspace_check_update(
        app: AppHandle,
        state: State<'_, PendingUpdate>,
        channel: String,
    ) -> Result<Option<Offer>, String> {
        let mut pending = state.0.try_lock().map_err(|_| BUSY)?;
        *pending = None;
        let mut newest: Option<(Version, Update)> = None;
        let mut checked = false;
        for feed in feed_urls(&channel)? {
            let updater = app
                .updater_builder()
                .endpoints(vec![feed.parse().map_err(|_| STALE)?])
                .map_err(|_| STALE)?
                .timeout(Duration::from_secs(15))
                .build()
                .map_err(|_| STALE)?;
            match updater.check().await {
                Ok(Some(update)) => {
                    let version = Version::parse(&update.version).map_err(|_| STALE)?;
                    if newest.as_ref().is_none_or(|(v, _)| version > *v) {
                        newest = Some((version, update));
                    }
                    checked = true;
                }
                Ok(None) | Err(Error::TargetsNotFound(_) | Error::TargetNotFound(_)) => {
                    checked = true
                }
                Err(_) => continue, // A beta feed may not have been published yet.
            }
        }
        if !checked {
            return Err("Could not reach Workspace releases. Try again later.".into());
        }
        let Some((_, update)) = newest else {
            if let Ok(path) = cache_path(&app) {
                let _ = fs::remove_file(path);
            }
            return Ok(None);
        };
        let target = tauri_plugin_updater::target().ok_or(STALE)?;
        let deb = matches!(
            tauri::utils::platform::bundle_type(),
            Some(tauri::utils::config::BundleType::Deb)
        );
        let name = expected_filename(&target, &update.version, deb).ok_or(STALE)?;
        if !matches_asset(
            update.download_url.as_str(),
            &update.signature,
            &update.version,
            &name,
        ) {
            return Err("The published update does not match this device.".into());
        }
        // Do not let the updater replace an unpackaged developer binary.
        let manual = cfg!(debug_assertions) || tauri::utils::platform::bundle_type().is_none();
        let info = Offer {
            url: format!("{RELEASES}/tag/v{}", update.version),
            version: update.version.clone(),
            notes: update
                .body
                .as_deref()
                .unwrap_or_default()
                .chars()
                .take(4000)
                .collect(),
            manual,
        };
        if !manual {
            *pending = Some(update);
        }
        Ok(Some(info))
    }

    fn read_cached(path: &std::path::Path) -> Result<Vec<u8>, String> {
        let len = fs::metadata(path).map_err(|_| RETRY)?.len();
        if len == 0 || len > MAX_SIZE {
            return Err(RETRY.into());
        }
        fs::read(path).map_err(|_| RETRY.into())
    }

    #[tauri::command]
    pub async fn workspace_download_update(
        app: AppHandle,
        state: State<'_, PendingUpdate>,
        version: String,
    ) -> Result<(), String> {
        let guard = state.0.try_lock().map_err(|_| BUSY)?;
        let update = guard
            .as_ref()
            .filter(|u| u.version == version)
            .ok_or(STALE)?;
        let path = cache_path(&app)?;
        if let Ok(bytes) = read_cached(&path) {
            if update.verify(&bytes).is_ok() {
                return Ok(());
            }
        }
        const NETWORK: &str = "Download interrupted. Check your connection and try again.";
        let mut response = reqwest::Client::builder()
            .https_only(true)
            .timeout(Duration::from_secs(900))
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(45))
            .build()
            .map_err(|_| NETWORK)?
            .get(update.download_url.clone())
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(|_| NETWORK)?;
        let total = response.content_length();
        if total.is_some_and(|len| len > MAX_SIZE) {
            return Err("Update exceeds the size limit.".into());
        }
        let mut bytes = Vec::new();
        let mut last = Instant::now();
        while let Some(chunk) = response.chunk().await.map_err(|_| NETWORK)? {
            let downloaded = (bytes.len() + chunk.len()) as u64;
            if downloaded > MAX_SIZE {
                return Err("Update exceeds the size limit.".into());
            }
            bytes.extend_from_slice(&chunk);
            if last.elapsed() >= Duration::from_millis(100) || Some(downloaded) == total {
                let _ = app.emit("workspace-update-progress", Progress { downloaded, total });
                last = Instant::now();
            }
        }
        update
            .verify(&bytes)
            .map_err(|_| "Could not verify this update. The existing installation is unchanged.")?;
        let dir = path.parent().ok_or(STALE)?;
        fs::create_dir_all(dir).map_err(|_| "Could not create the update folder.")?;
        // Avoid following an existing file/symlink. Interrupted writes are
        // harmless because the signature is rechecked before every use.
        let _ = fs::remove_file(&path);
        use std::io::Write;
        fs::File::create_new(path)
            .and_then(|mut f| f.write_all(&bytes))
            .map_err(|_| "Could not save the update. Check free disk space.".to_string())
    }

    #[tauri::command]
    pub async fn workspace_install_update(
        app: AppHandle,
        state: State<'_, PendingUpdate>,
        version: String,
    ) -> Result<(), String> {
        let guard = state.0.try_lock().map_err(|_| BUSY)?;
        let update = guard
            .as_ref()
            .filter(|u| u.version == version)
            .ok_or(STALE)?
            .clone();
        let path = cache_path(&app)?;
        let sessions = app
            .state::<crate::terminal::TerminalSessions>()
            .inner()
            .clone();
        spawn_blocking(move || {
            let bytes = read_cached(&path)?;
            sessions.while_idle(|| {
                update.install(&bytes).map_err(|error| {
                    if update.verify(&bytes).is_err() {
                        RETRY.to_string()
                    } else {
                        format!("Could not install the update. {error}")
                    }
                })
            })
        })
        .await
        .map_err(|_| "The installer could not start.")??;
        // Windows exits into NSIS, which relaunches Workspace itself.
        app.request_restart();
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        // tauri-build 2.7 only attaches the Common Controls v6 manifest to
        // binaries. The Windows test harness also imports TaskDialogIndirect.
        #[cfg(all(windows, target_env = "msvc"))]
        #[link(name = "resource")]
        extern "C" {}

        #[test]
        fn signed_fixture_requires_matching_bytes_and_release_version() {
            // A disposable test key signed this fixture with the same Tauri CLI
            // command as release-assets.mjs. No network or installer is used.
            const KEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDFERjA3QjdENTFFNkMxOTMKUldTVHdlWlJmWHZ3SFVvbFNHbmJvbGFLaVR6dXluWmVrK1RPQTB5cjhIdnY3VGRZbENaMTJ0TlYK";
            const SIG: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVTVHdlWlJmWHZ3SFI4VmtJQXpaSTliTEVNT0FtMHMrd05jZzJtSGwzeFE3dSs3cFdtRmVTNzJMaXZzdE43MHlINVlHRHk4S0pIOTdEdm1zeWhoVW9PNEpsZ0FkNzVhTEFFPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4NDA4MjUxCWZpbGU6V29ya3NwYWNlLTEuMi4zLXdpbmRvd3MteDY0LXNldHVwLmV4ZQl2ZXJzaW9uOjEuMi4zCjBKTG52c3RwdTExVlZKNUIvZUJuRkJiemtFL0RoaDhjTVd4VmRvVzN5bC9WdGZhQkpPelcrd3JOVDRtaG9rRUkyYm5JTktIb21LYWI3Uk1pa2VMRkJnPT0K";
            let mut context = tauri::test::mock_context(tauri::test::noop_assets());
            context.config_mut().plugins.0.insert(
                "updater".into(),
                serde_json::json!({ "pubkey": KEY, "requireSignedVersion": true }),
            );
            let app = tauri::test::mock_builder()
                .plugin(tauri_plugin_updater::Builder::new().build())
                .build(context)
                .unwrap();
            let updater = app
                .updater_builder()
                .target("windows-x86_64")
                .endpoints(vec![feed_urls("stable").unwrap()[0].parse().unwrap()])
                .unwrap()
                .build()
                .unwrap();
            let name = "Workspace-1.2.3-windows-x64-setup.exe";
            let url = format!("{RELEASES}/download/v1.2.3/{name}");
            assert!(matches_asset(&url, SIG, "1.2.3", name));
            let restore = |version: &str| {
                updater.restore_update(serde_json::json!({
                "version":version,
                "platforms":{"windows-x86_64":{"signature": SIG, "url":url, "sha256":"unused"}}
            })).unwrap()
            };
            let update = restore("1.2.3").unwrap();
            let bytes = b"Workspace test installer";
            assert!(update.verify(bytes).is_ok());
            assert!(update.verify(b"damaged").is_err());
            assert!(restore("1.2.4").unwrap().verify(bytes).is_err());
            assert!(restore("0.0.1").is_none());
        }

        #[test]
        fn only_beta_users_check_both_feeds() {
            let stable = feed_urls("stable").unwrap();
            assert_eq!(stable.len(), 1);
            assert_eq!(&feed_urls("beta").unwrap()[1..], stable.as_slice());
            assert!(feed_urls("https://example.com").is_err());
        }
        #[test]
        fn native_formats_are_distinct() {
            for (target, deb, suffix) in [
                ("windows-i686", false, "windows-x86-setup.exe"),
                ("linux-aarch64", true, "linux-arm64.deb"),
                ("linux-x86_64", false, "linux-x64.AppImage"),
                ("darwin-aarch64", false, "macos-arm64.app.tar.gz"),
            ] {
                assert_eq!(
                    expected_filename(target, "1.2.3", deb).unwrap(),
                    format!("Workspace-1.2.3-{suffix}")
                );
            }
        }
        #[test]
        fn requires_github_release_and_correct_signed_filename() {
            let name = "Workspace-1.2.3-windows-x64-setup.exe";
            let signature=STANDARD.encode(format!("untrusted comment: test\nsig\ntrusted comment: timestamp:1\tfile:{name}\tversion:1.2.3\nglobal"));
            let url = format!("{RELEASES}/download/v1.2.3/{name}");
            assert!(matches_asset(&url, &signature, "1.2.3", name));
            assert!(!matches_asset(
                &url.replace("x64", "x86"),
                &signature,
                "1.2.3",
                &name.replace("x64", "x86")
            ));
            assert!(!matches_asset(
                &url.replace("github.com", "example.org"),
                &signature,
                "1.2.3",
                name
            ));
        }
    }
}
