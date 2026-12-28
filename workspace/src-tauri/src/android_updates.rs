//! The webview chooses a channel and requests a checked version. Release
//! selection, APK verification and the private cache path stay native.

use crate::{
    android_release::{select, Update},
    updates::RELEASES,
};
use reqwest::blocking::Client;
use semver::Version;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{Read, Write},
    path::Path,
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{
    plugin::{Builder, PluginHandle, TauriPlugin},
    AppHandle, Emitter, Manager, Wry,
};

const MAX_APK: u64 = 512 * 1024 * 1024;
const MAX_MANIFEST: u64 = 1024 * 1024;
const PLAY_URL: &str =
    "https://play.google.com/store/apps/details?id=com.singdevelopments.workspace";

struct Updater {
    bridge: Option<PluginHandle<Wry>>,
    pending: Mutex<Option<Update>>,
}

pub fn init() -> TauriPlugin<Wry> {
    Builder::new("workspace-updates")
        .setup(|app, api| {
            let bridge = if option_env!("WORKSPACE_ANDROID_UPDATER").is_some() {
                Some(api.register_android_plugin(
                    "com.singdevelopments.workspace",
                    "WorkspaceUpdater",
                )?)
            } else {
                None
            };
            app.manage(Updater {
                bridge,
                pending: Mutex::default(),
            });
            Ok(())
        })
        .build()
}

// The shared Android bridge is present in both APK and Play builds. Feedback
// must never wait on the updater's network or installation lock.
#[tauri::command]
pub async fn workspace_haptic(app: AppHandle, kind: String) -> Result<(), String> {
    let state = app.state::<Updater>();
    let bridge = state.bridge.as_ref().ok_or("Android bridge unavailable")?;
    bridge
        .run_mobile_plugin_async("haptic", json!({"kind":kind}))
        .await
        .map_err(|_| "Haptic feedback unavailable".into())
}

#[derive(Deserialize)]
struct Store {
    play: bool,
    version: Option<String>,
}

// Serialize check, download and install off the event loop. In particular a
// second check cannot switch the pending release mid-download.
async fn run<T: Send + 'static>(
    app: AppHandle,
    task: impl FnOnce(&AppHandle, &PluginHandle<Wry>, &mut Option<Update>) -> Result<T, String>
        + Send
        + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Updater>();
        let bridge = state.bridge.as_ref().ok_or(
            "This build lacks Android updates. Run scripts/sync-android-updater.py after Android init.",
        )?;
        let mut pending = state.pending.try_lock().map_err(|_| "An update operation is already running.")?;
        task(&app, bridge, &mut pending)
    }).await.map_err(|_| "The update operation stopped unexpectedly.")?
}

fn client(timeout: u64) -> Result<Client, String> {
    Client::builder()
        .https_only(true)
        .connect_timeout(Duration::from_secs(12))
        .timeout(Duration::from_secs(timeout))
        .user_agent("Workspace-Android")
        .build()
        .map_err(|_| "Could not start the update service.".into())
}

fn check_feed(client: &Client, feed: &str, installed: &Version) -> Result<Option<Update>, String> {
    let response = client
        .get(feed)
        .send()
        .map_err(|_| "Could not reach GitHub to check for updates.")?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    let response = response
        .error_for_status()
        .map_err(|_| "GitHub could not provide the update details.")?;
    let data: Value = serde_json::from_reader(response.take(MAX_MANIFEST))
        .map_err(|_| "Invalid update details.")?;
    select(&data, installed, std::env::consts::ARCH)
}

#[tauri::command]
pub async fn workspace_check_update(
    app: AppHandle,
    channel: String,
) -> Result<Option<Value>, String> {
    let feeds = crate::updates::feed_urls(&channel)?;
    run(app, move |app, bridge, pending| {
        let store: Store = bridge
            .run_mobile_plugin("checkStore", ())
            .map_err(|e| e.to_string())?;
        if store.play {
            *pending = None;
            return Ok(store.version.map(|version| {
                json!({
                    "version": version, "notes": "Available on Google Play.",
                    "manual": true, "url": PLAY_URL,
                })
            }));
        }
        let client = client(25)?;
        let mut newest: Option<Update> = None;
        let mut error = None;
        for feed in feeds {
            match check_feed(&client, &feed, &app.package_info().version) {
                Ok(Some(next))
                    if newest
                        .as_ref()
                        .is_none_or(|prev| next.version > prev.version) =>
                {
                    newest = Some(next)
                }
                Err(message) => error = Some(message),
                _ => (),
            }
        }
        if newest.is_none() {
            if let Some(error) = error {
                return Err(error);
            }
            if let Ok(dir) = app.path().app_cache_dir() {
                let _ = fs::remove_file(dir.join("Workspace-update.apk"));
            }
        }
        *pending = newest;
        Ok(pending.as_ref().map(|update| {
            json!({
                "version":update.version.to_string(), "notes":update.notes, "manual":false,
                "url":format!("{RELEASES}/tag/v{}", update.version),
            })
        }))
    })
    .await
}

fn download(app: &AppHandle, update: &Update, file: &Path) -> Result<(), String> {
    let mut response = client(600)?
        .get(&update.url)
        .send()
        .and_then(|r| r.error_for_status())
        .map_err(|_| "Could not download the Android update. Try again.")?;
    let total = response.content_length();
    if total.is_some_and(|bytes| bytes > MAX_APK) {
        return Err("The update exceeds the download size limit.".into());
    }
    let mut output = File::create(file).map_err(|_| "Cannot create the update file.")?;
    let mut hash = Sha256::new();
    let mut downloaded = 0u64;
    let mut last = Instant::now();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = response
            .read(&mut buf)
            .map_err(|_| "The download was interrupted. Try again.")?;
        downloaded += n as u64;
        if downloaded > MAX_APK {
            return Err("The update exceeds the download size limit.".into());
        }
        if n == 0 || last.elapsed() >= Duration::from_millis(125) {
            let _ = app.emit(
                "workspace-update-progress",
                json!({"downloaded":downloaded,"total":total}),
            );
            last = Instant::now();
        }
        if n == 0 {
            break;
        }
        output
            .write_all(&buf[..n])
            .map_err(|_| "Could not save the update. Check available storage.")?;
        hash.update(&buf[..n]);
    }
    if downloaded == 0
        || total.is_some_and(|size| size != downloaded)
        || format!("{:x}", hash.finalize()) != update.sha256
    {
        return Err("The downloaded update failed verification. Download it again.".into());
    }
    Ok(())
}

fn verified(file: &Path, update: &Update) -> bool {
    let Ok(mut input) = File::open(file) else {
        return false;
    };
    let mut hash = Sha256::new();
    std::io::copy(&mut input, &mut hash).is_ok()
        && format!("{:x}", hash.finalize()) == update.sha256
}

async fn apply(app: AppHandle, version: String, install: bool) -> Result<(), String> {
    run(app, move |app, bridge, pending| {
        let update = pending
            .as_ref()
            .filter(|item| item.version.to_string() == version)
            .ok_or("Check for updates again before continuing.")?;
        let dir = app
            .path()
            .app_cache_dir()
            .map_err(|_| "Could not open the update cache.")?;
        let file = dir.join("Workspace-update.apk");
        if !verified(&file, update) {
            if install {
                return Err("Download again to replace the missing or damaged update.".into());
            }
            let part = file.with_extension("part");
            let result = download(app, update, &part).and_then(|()| {
                fs::rename(&part, &file).map_err(|_| "Could not save the downloaded update.".into())
            });
            if let Err(error) = result {
                let _ = fs::remove_file(part);
                return Err(error);
            }
        }
        // Verify Android's actual package and signer on both paths. The APK has
        // a fixed private cache path and only Android can confirm installation.
        let action = if install { "install" } else { "verify" };
        bridge
            .run_mobile_plugin(action, json!({ "version":version }))
            .map_err(|e| {
                if !install {
                    let _ = fs::remove_file(file);
                }
                e.to_string()
            })
    })
    .await
}

#[tauri::command]
pub async fn workspace_download_update(app: AppHandle, version: String) -> Result<(), String> {
    apply(app, version, false).await
}

#[tauri::command]
pub async fn workspace_install_update(app: AppHandle, version: String) -> Result<(), String> {
    apply(app, version, true).await
}
