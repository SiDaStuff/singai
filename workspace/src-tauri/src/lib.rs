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
mod commands;
mod discovery;
mod edit_review;
mod mcp;
mod safety;
mod scope;
mod tools;
mod tree;

use std::path::PathBuf;
use std::sync::Mutex;
use tauri::Manager;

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
    tauri::Builder::default()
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
        ])
        .build(tauri::generate_context!())
        .expect("error while building Workspace")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                if let Ok(mut manager) = app.state::<McpState>().manager.lock() {
                    *manager = mcp::McpManager::new();
                }
            }
        });
}
