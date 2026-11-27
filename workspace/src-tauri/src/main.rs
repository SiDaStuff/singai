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

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod discovery;
mod scope;
mod tools;
mod tree;

use std::path::PathBuf;
use std::sync::Mutex;

/// Persisted app state: the last workspace selection (restored on launch).
pub struct WorkspaceState {
    pub root: Mutex<Option<PathBuf>>,
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(WorkspaceState {
            root: Mutex::new(None),
        })
        .invoke_handler(tauri::generate_handler![
            commands::open_folder,
            commands::set_workspace,
            commands::get_workspace,
            commands::list_tree,
            commands::read_file,
            commands::run_project_tool,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Workspace");
}
