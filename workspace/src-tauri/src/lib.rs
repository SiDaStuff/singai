//! Workspace — a desktop coding environment by Sing Developments.
//!
//! Rust + Tauri 2. The heavy lifting lives in the modules:
//!   * [`scope`] — the single filesystem security boundary (traversal, symlink
//!     and `.env` protection scoped to the selected workspace),
//!   * [`tree`] — the bounded, gitignore-aware project-tree listing,
//!   * [`commands`] — the Tauri command surface the frontend calls.
//!
//! This stage is chat + file navigation only: no autonomous file editing, no
//! terminal execution, no subagents.
//!
//! This crate is both a desktop binary (src/main.rs calls [`run`]) and the
//! library Tauri's Android/iOS shell links against. The `#[cfg_attr(mobile,
//! tauri::mobile_entry_point)]` attribute installs the platform entry point
//! that the Android/iOS runtime invokes when this crate is built for mobile.

mod agent_mode;
#[cfg(any(test, target_os = "android"))]
mod android_release;
#[cfg(target_os = "android")]
mod android_updates;
mod commands;
mod discovery;
mod edit_review;
mod mcp;
mod safety;
mod scope;
mod terminal;
mod tools;
mod tree;
mod updates;
#[cfg(target_os = "android")]
use android_updates as app_updates;
#[cfg(desktop)]
use updates::desktop as app_updates;

use std::path::PathBuf;
use std::sync::Mutex;
use tauri::Manager;

#[cfg(desktop)]
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem, Submenu},
    Emitter,
};

/// Persisted app state: the last workspace selection (restored on launch).
pub struct WorkspaceState {
    pub root: Mutex<Option<PathBuf>>,
}

/// Managed state for the Model Context Protocol client (server sessions + the
/// user's configured server list). Guarded by a Mutex so commands can share it.
pub struct McpState {
    pub manager: Mutex<mcp::McpManager>,
    pub config: Mutex<Vec<mcp::McpConfig>>,
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Serve only the two bundled, isolated viewers. Never resolve paths on disk.
    let builder =
        tauri::Builder::default().register_uri_scheme_protocol("sing-sandbox", |_ctx, request| {
            let html: &[u8] = match request.uri().path() {
                "/media.html" => include_bytes!("../../public/sandbox/media.html"),
                _ => include_bytes!("../../public/sandbox/index.html"),
            };
            tauri::http::Response::builder()
                .header("Content-Type", "text/html; charset=utf-8")
                .header("X-Content-Type-Options", "nosniff")
                .header("Cache-Control", "no-store")
                .body(html.to_vec())
                .expect("static sandbox response")
        });

    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(app_updates::PendingUpdate::default())
        .menu(|handle| {
            let new_chat = MenuItem::with_id(
                handle,
                "new-chat",
                "New conversation",
                true,
                Some("CmdOrCtrl+N"),
            )?;
            let search = MenuItem::with_id(
                handle,
                "search-conversations",
                "Search conversations",
                true,
                Some("CmdOrCtrl+K"),
            )?;
            let settings =
                MenuItem::with_id(handle, "settings", "Settings", true, Some("CmdOrCtrl+,"))?;
            let file_menu = Submenu::with_items(
                handle,
                "File",
                true,
                &[
                    &new_chat,
                    &search,
                    &settings,
                    &PredefinedMenuItem::separator(handle)?,
                    &PredefinedMenuItem::quit(handle, None)?,
                ],
            )?;
            let edit_menu = Submenu::with_items(
                handle,
                "Edit",
                true,
                &[
                    &PredefinedMenuItem::undo(handle, None)?,
                    &PredefinedMenuItem::redo(handle, None)?,
                    &PredefinedMenuItem::separator(handle)?,
                    &PredefinedMenuItem::cut(handle, None)?,
                    &PredefinedMenuItem::copy(handle, None)?,
                    &PredefinedMenuItem::paste(handle, None)?,
                    &PredefinedMenuItem::select_all(handle, None)?,
                ],
            )?;
            let window_menu = Submenu::with_items(
                handle,
                "Window",
                true,
                &[
                    &PredefinedMenuItem::minimize(handle, None)?,
                    &PredefinedMenuItem::maximize(handle, None)?,
                    &PredefinedMenuItem::close_window(handle, None)?,
                ],
            )?;
            Menu::with_items(handle, &[&file_menu, &edit_menu, &window_menu])
        })
        .on_menu_event(|app, event| {
            let action = match event.id().as_ref() {
                "new-chat" => "new-chat",
                "search-conversations" => "search-conversations",
                "settings" => "settings",
                _ => return,
            };
            let _ = app.emit("workspace-menu-action", action);
        });

    #[cfg(target_os = "android")]
    let builder = builder.plugin(android_updates::init());
    builder
        .plugin(tauri_plugin_dialog::init())
        // Open external links (http/https/mailto) in the OS browser / default app
        // instead of navigating the webview or doing nothing.
        .plugin(tauri_plugin_opener::init())
        // Real OS file writes for the native save dialog (content:// on Android)
        // and a real OS clipboard so image Copy works in the webview shell.
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(WorkspaceState {
            root: Mutex::new(None),
        })
        .manage(commands::AgentModeState::default())
        .manage(terminal::TerminalSessions::default())
        .manage(McpState {
            manager: Mutex::new(mcp::McpManager::new()),
            config: Mutex::new(Vec::new()),
        })
        .setup(|app| {
            // Restore the last opened workspace folder if it still exists on disk.
            if let Ok(dir) = app.path().app_config_dir() {
                let file = dir.join("last_workspace.txt");
                if let Ok(raw) = std::fs::read_to_string(&file) {
                    let trimmed = raw.trim();
                    if !trimmed.is_empty() {
                        let p = PathBuf::from(trimmed);
                        if p.is_dir() {
                            if let Ok(canonical) = scope::set_root(&p) {
                                let state = app.state::<WorkspaceState>();
                                if let Ok(mut guard) = state.root.lock() {
                                    *guard = Some(canonical);
                                };
                            }
                        }
                    }
                }
            }
            // Load the persisted MCP server config (if any) into managed state.
            if let Ok(dir) = app.path().app_config_dir() {
                match mcp::load_config(Some(&dir)) {
                    Ok(configs) => {
                        if let Ok(mut guard) = app.state::<McpState>().config.lock() {
                            *guard = configs;
                        }
                    }
                    Err(error) => eprintln!("{error}"),
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            #[cfg(target_os = "android")]
            android_updates::workspace_haptic,
            #[cfg(any(desktop, target_os = "android"))]
            app_updates::workspace_check_update,
            #[cfg(any(desktop, target_os = "android"))]
            app_updates::workspace_download_update,
            #[cfg(any(desktop, target_os = "android"))]
            app_updates::workspace_install_update,
            commands::open_folder,
            commands::set_workspace,
            commands::get_workspace,
            commands::list_tree,
            commands::read_file,
            commands::run_project_tool,
            commands::write_file,
            commands::edit_file,
            commands::delete_path,
            commands::make_dir,
            commands::run_command,
            commands::read_command,
            commands::write_command_input,
            commands::write_terminal_text,
            commands::press_terminal_key,
            commands::stop_command,
            commands::close_command_sessions,
            commands::check_command,
            commands::list_edit_changes,
            commands::review_edits,
            commands::get_mcp_config,
            commands::get_mcp_status,
            commands::refresh_mcp_servers,
            commands::mcp_request,
            commands::set_mcp_config,
            commands::list_mcp_tools,
            commands::call_mcp_tool,
            commands::save_data_file,
            commands::copy_image_to_clipboard,
            commands::read_dropped_file,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Workspace")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                app.state::<terminal::TerminalSessions>().close_all();
                if let Ok(mut manager) = app.state::<McpState>().manager.lock() {
                    *manager = mcp::McpManager::new();
                }
            }
        });
}
