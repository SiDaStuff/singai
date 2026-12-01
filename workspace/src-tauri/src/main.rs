//! Desktop launcher for the Workspace app.
//!
//! The full Tauri builder and app state live in [`lib::run`] (src/lib.rs), which
//! is shared with the Android/iOS builds. This binary only starts the app on
//! desktop; on Windows the `windows_subsystem` attribute keeps a console window
//! from appearing.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    workspace_lib::run()
}
