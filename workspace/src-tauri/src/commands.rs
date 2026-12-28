//! Tauri commands: the surface the React frontend calls. Every filesystem
//! command goes through the workspace scope in [`crate::scope`]; nothing here
//! grants access directly.

use serde::Serialize;
use tauri::{Manager, State};

use crate::agent_mode::AgentMode;
use crate::safety::{self, Decision};
use crate::scope;
use crate::tree::{self, TreeNode};
use crate::WorkspaceState;

/// The current agent permission mode, held in app state (default Ask).
#[derive(Default)]
#[allow(dead_code)]
pub struct AgentModeState(std::sync::Mutex<Option<AgentMode>>);

/// A small text file opened in the editor.
#[derive(Serialize)]
pub struct FileContent {
    /// Path relative to the workspace root (with `/` separators).
    pub rel: String,
    pub content: String,
    /// Newline-joined first line as a title hint (no secrets ever reach here:
    /// .env files are refused upstream).
    pub name: String,
}

/// Information about the currently open workspace.
#[derive(Serialize)]
pub struct WorkspaceInfo {
    /// Human name: the folder's file name.
    pub name: String,
    /// The full canonical path.
    pub path: String,
}

/// A user-dropped file copied into the composer as a normal browser File.
#[derive(Serialize)]
pub struct DroppedFile {
    pub name: String,
    pub size: u64,
    pub data_base64: String,
}

/// Read a regular file only after the desktop user drops it onto the app.
/// Files are capped to the same per-file limit as the composer; directories,
/// symlinks and oversized inputs are refused before their contents are read.
#[tauri::command]
pub async fn read_dropped_file(path: String) -> Result<DroppedFile, String> {
    #[cfg(not(desktop))]
    {
        let _ = path;
        Err("File drop is only available in the desktop app".to_string())
    }
    #[cfg(desktop)]
    {
        const MAX_DROPPED_BYTES: u64 = 50 * 1024 * 1024;
        tauri::async_runtime::spawn_blocking(move || {
            use std::io::Read;

            let path = std::path::PathBuf::from(path);
            let metadata = std::fs::symlink_metadata(&path)
                .map_err(|error| format!("Cannot read dropped file: {error}"))?;
            if !metadata.file_type().is_file() {
                return Err("Only regular files can be attached".to_string());
            }
            if metadata.len() > MAX_DROPPED_BYTES {
                return Err("Dropped files must be 50 MB or smaller".to_string());
            }
            let name = path
                .file_name()
                .and_then(|name| name.to_str())
                .filter(|name| !name.is_empty())
                .ok_or_else(|| "Dropped file has an invalid name".to_string())?
                .to_string();
            let file = std::fs::File::open(&path)
                .map_err(|error| format!("Cannot open dropped file: {error}"))?;
            let mut bytes = Vec::with_capacity(metadata.len() as usize);
            file.take(MAX_DROPPED_BYTES + 1)
                .read_to_end(&mut bytes)
                .map_err(|error| format!("Cannot read dropped file: {error}"))?;
            if bytes.is_empty() {
                return Err("Dropped file is empty".to_string());
            }
            if bytes.len() as u64 > MAX_DROPPED_BYTES {
                return Err("Dropped files must be 50 MB or smaller".to_string());
            }
            use base64::Engine as _;
            Ok(DroppedFile {
                name,
                size: bytes.len() as u64,
                data_base64: base64::engine::general_purpose::STANDARD.encode(bytes),
            })
        })
        .await
        .map_err(|error| format!("Dropped-file read task failed: {error}"))?
    }
}

/// Open the native directory picker and set the selection as the workspace.
///
/// Uses the `tauri-plugin-dialog` so the picker is the OS-native one. The
/// chosen path is canonicalized and stored as the root; every later command is
/// scoped to it. Returns the workspace info, or `None` when the user cancels.
///
/// Desktop only: the `tauri-plugin-dialog` folder picker is not available on
/// Android/iOS (there is no OS folder picker), so the command is compiled to a
/// clear "not available on this platform" error on mobile. The frontend only
/// calls it when `isDesktop()` (the Tauri shell), so mobile never hits it.
#[tauri::command]
pub async fn open_folder(
    app: tauri::AppHandle,
    state: State<'_, WorkspaceState>,
    sessions: State<'_, crate::terminal::TerminalSessions>,
) -> Result<Option<WorkspaceInfo>, String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        use tauri_plugin_dialog::DialogExt;

        // The dialog callback drives the result through a channel; the bounded
        // wait runs on a blocking thread so the async runtime is never pinned.
        // `pick_folder` yields Option<Result<PathBuf, _>>: None = cancelled,
        // Some(Err) = the plugin could not resolve the selection.
        let (tx, rx) = std::sync::mpsc::channel::<Option<Result<std::path::PathBuf, String>>>();
        app.dialog().file().pick_folder(move |folder| {
            let path = folder.map(|f| f.into_path().map_err(|e| e.to_string()));
            let _ = tx.send(path);
        });

        let picked = tauri::async_runtime::spawn_blocking(move || {
            rx.recv_timeout(std::time::Duration::from_secs(600))
                .map_err(|_| "folder picker closed".to_string())
        })
        .await
        .map_err(|e| format!("folder picker failed: {e}"))??;

        let Some(path) = picked else {
            return Ok(None); // user cancelled
        };
        let path = path?;

        let canonical = scope::set_root(&path)?;
        if state
            .root
            .lock()
            .ok()
            .and_then(|root| root.clone())
            .is_some_and(|old| old != canonical)
        {
            sessions.close_all();
        }
        persist_workspace(&app, &state, &canonical);
        Ok(Some(workspace_info_from(&canonical)))
    }

    // Mobile: the workspace is a desktop-only coding environment; the folder
    // picker does not exist on Android/iOS.
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (&app, &state, &sessions);
        Err("opening a project folder is not supported on this platform".to_string())
    }
}

/// Keep the given path as the current workspace (used when restoring a prior
/// selection). The path is canonicalized and must be a directory.
#[tauri::command]
pub async fn set_workspace(
    app: tauri::AppHandle,
    state: State<'_, WorkspaceState>,
    sessions: State<'_, crate::terminal::TerminalSessions>,
    path: String,
) -> Result<WorkspaceInfo, String> {
    let canonical = scope::set_root(std::path::Path::new(&path))?;
    if state
        .root
        .lock()
        .ok()
        .and_then(|root| root.clone())
        .is_some_and(|old| old != canonical)
    {
        sessions.close_all();
    }
    persist_workspace(&app, &state, &canonical);
    Ok(workspace_info_from(&canonical))
}

fn persist_workspace(
    app: &tauri::AppHandle,
    state: &State<'_, WorkspaceState>,
    canonical: &std::path::Path,
) {
    if let Ok(mut guard) = state.root.lock() {
        *guard = Some(canonical.to_path_buf());
    }
    if let Ok(dir) = app.path().app_config_dir() {
        let _ = std::fs::create_dir_all(&dir);
        let _ = std::fs::write(
            dir.join("last_workspace.txt"),
            canonical.to_string_lossy().as_bytes(),
        );
    }
}

/// Information about the current workspace (name + full path).
#[tauri::command]
pub async fn get_workspace(
    state: State<'_, WorkspaceState>,
) -> Result<Option<WorkspaceInfo>, String> {
    // Prefer the persisted selection (restored on app start) over the in-memory
    // one; both are canonicalized when set.
    if let Some(p) = state.root.lock().map(|g| g.clone()).unwrap_or(None) {
        if let Ok(canonical) = scope::set_root(&p) {
            return Ok(Some(workspace_info_from(&canonical)));
        }
    }
    match scope::root() {
        Ok(canonical) => Ok(Some(workspace_info_from(&canonical))),
        Err(_) => Ok(None),
    }
}

/// List the workspace tree (bounded, gitignore-aware).
#[tauri::command]
pub async fn list_tree() -> Result<Vec<TreeNode>, String> {
    let root = scope::root()?;
    // The scan is synchronous and bounded; run it on a blocking thread so the
    // async runtime is never pinned.
    tauri::async_runtime::spawn_blocking(move || {
        let limits = tree::DEFAULT_LIMITS;
        tree::build_tree(&root, limits.max_depth, limits.max_entries)
    })
    .await
    .map_err(|e| format!("tree scan failed: {e}"))
}

/// Read a text file inside the workspace (refuses .env / key material).
#[tauri::command]
pub async fn read_file(rel: String) -> Result<FileContent, String> {
    // 2 MB display cap: larger files get a clear message instead of freezing
    // the editor panel.
    const MAX_DISPLAY_BYTES: u64 = 2 * 1024 * 1024;
    let content = scope::read_file_scoped(&rel, MAX_DISPLAY_BYTES)?;
    let path = scope::resolve_inside(&rel)?;
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| rel.clone());
    let rel_norm = path
        .strip_prefix(scope::root()?)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or(rel);
    Ok(FileContent {
        rel: rel_norm,
        content,
        name,
    })
}

fn workspace_info_from(canonical: &std::path::Path) -> WorkspaceInfo {
    WorkspaceInfo {
        name: canonical
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| canonical.to_string_lossy().to_string()),
        path: canonical.to_string_lossy().to_string(),
    }
}

// ---------------------------------------------------------------------------
// Project intelligence tools (Stage 2)
//
// Read-only operations the AI agent invokes through the frontend bridge. Every
// one goes through the workspace scope; results are structured and bounded so
// the model never receives enormous context. Serialized as `serde_json::Value`
// so the frontend bridge can hand them to the chat loop uniformly.
// ---------------------------------------------------------------------------

/// A uniform tool result envelope: `ok` tools return `{"ok":true,"result":...}`,
/// failures return `{"ok":false,"error":"..."}` so the model sees a readable
/// failure instead of a raw backend exception.
#[derive(serde::Serialize)]
pub struct ToolEnvelope {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Run one project tool by name. The tool id is validated here — the frontend
/// can only invoke the five read-only tools, nothing else.
#[tauri::command]
pub async fn run_project_tool(
    name: String,
    args: serde_json::Value,
) -> Result<ToolEnvelope, String> {
    // Heavy scans run on a blocking thread so the async runtime is never pinned.
    tauri::async_runtime::spawn_blocking(move || run_tool_sync(&name, &args))
        .await
        .map_err(|e| format!("tool execution failed: {e}"))
}

fn run_tool_sync(name: &str, args: &serde_json::Value) -> ToolEnvelope {
    // `run_tool_sync` returns the envelope directly (not a Result), so argument
    // extraction maps into the Result below instead of using `?`.
    let result: Result<serde_json::Value, String> = match name {
        "list_project_files" => {
            let dir = args.get("dir").and_then(|v| v.as_str()).unwrap_or("");
            let depth = args.get("depth").and_then(|v| v.as_u64()).unwrap_or(1) as usize;
            crate::tools::list_project_files(dir, depth)
                .map(|r| serde_json::to_value(r).unwrap_or(serde_json::Value::Null))
        }
        "read_project_file" => match args.get("path").and_then(|v| v.as_str()) {
            Some(rel) => crate::tools::read_project_file(rel)
                .map(|r| serde_json::to_value(r).unwrap_or(serde_json::Value::Null)),
            None => Err("missing 'path' argument".to_string()),
        },
        "search_project_files" => match args.get("pattern").and_then(|v| v.as_str()) {
            Some(pattern) => crate::tools::search_project_files(pattern)
                .map(|r| serde_json::to_value(r).unwrap_or(serde_json::Value::Null)),
            None => Err("missing 'pattern' argument".to_string()),
        },
        "get_project_structure" => crate::tools::get_project_structure()
            .map(|r| serde_json::to_value(r).unwrap_or(serde_json::Value::Null)),
        "read_project_file_page" => match (
            args.get("path").and_then(|v| v.as_str()),
            args.get("start_line"),
            args.get("end_line"),
        ) {
            (Some(rel), _, _) => {
                let start = args.get("start_line").and_then(|v| v.as_u64()).unwrap_or(1) as usize;
                let end =
                    args.get("end_line")
                        .and_then(|v| v.as_u64())
                        .unwrap_or((start.saturating_add(200)) as u64) as usize;
                crate::tools::read_project_file_page(rel, start, end)
                    .map(|r| serde_json::to_value(r).unwrap_or(serde_json::Value::Null))
            }
            (None, _, _) => Err("missing 'path' argument".to_string()),
        },
        "read_multiple_files" => match args.get("paths") {
            Some(serde_json::Value::Array(paths)) => {
                let rels: Vec<String> = paths
                    .iter()
                    .filter_map(|p| p.as_str().map(|s| s.to_string()))
                    .collect();
                crate::tools::read_multiple_files(&rels)
                    .map(|r| serde_json::to_value(r).unwrap_or(serde_json::Value::Null))
            }
            _ => Err("missing 'paths' array argument".to_string()),
        },
        "project_find" => {
            let query = args.get("query").and_then(|v| v.as_str());
            let in_dir = args.get("in_dir").and_then(|v| v.as_str());
            let glob = args.get("glob").and_then(|v| v.as_str());
            let max_results = args
                .get("max_results")
                .and_then(|v| v.as_u64())
                .map(|v| v as usize);
            match query {
                Some(q) => crate::tools::project_find(q, in_dir, glob, max_results)
                    .map(|r| serde_json::to_value(r).unwrap_or(serde_json::Value::Null)),
                None => Err("missing 'query' argument".to_string()),
            }
        }
        "get_project_info" => match scope::root() {
            Ok(root) => {
                let name = root
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_else(|| "project".to_string());
                let info = if args.get("overview_only").and_then(|v| v.as_bool()) == Some(true) {
                    crate::discovery::project_overview(&root, &name)
                } else {
                    crate::discovery::project_info(&root, &name)
                };
                Ok(serde_json::to_value(info).unwrap_or(serde_json::Value::Null))
            }
            Err(e) => Err(e),
        },
        _ => Err(format!("unknown tool \"{name}\"")),
    };
    match result {
        Ok(value) => ToolEnvelope {
            ok: true,
            result: Some(value),
            error: None,
        },
        Err(e) => ToolEnvelope {
            ok: false,
            result: None,
            error: Some(e),
        },
    }
}

// ---------------------------------------------------------------------------
// File editing (full Codex-style write access inside the workspace scope)
// ---------------------------------------------------------------------------

/// Result of a mutating file operation.
#[derive(Serialize)]
pub struct WriteResult {
    pub ok: bool,
    /// Canonical absolute path written.
    pub path: String,
    /// New file size in bytes (after the write).
    pub bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub change: Option<crate::edit_review::Change>,
}

/// Maximum bytes a single write may produce (50 MB — generous for source work).
const MAX_WRITE_BYTES: u64 = 50 * 1024 * 1024;

/// Create or overwrite a text file inside the workspace. `.env` and credential
/// files are refused (same policy as reading). `create_only` fails when the
/// file already exists (used for "create new file" UX).
#[tauri::command]
pub async fn write_file(
    rel: String,
    content: String,
    create_only: Option<bool>,
    review_run: Option<String>,
) -> Result<WriteResult, String> {
    let path = resolve_writable(&rel)?;
    if let Some(run) = review_run {
        let change = crate::edit_review::mutate(scope::root()?, path.clone(), run, |before| {
            if create_only.unwrap_or(false) && before.is_some() {
                return Err(format!("\"{rel}\" already exists"));
            }
            Ok(Some(content.clone()))
        })?;
        return Ok(WriteResult {
            ok: true,
            path: path.to_string_lossy().into(),
            bytes: content.len() as u64,
            change: Some(change),
        });
    }
    if create_only.unwrap_or(false) && path.exists() {
        return Err(format!("\"{rel}\" already exists"));
    }
    if path.is_dir() {
        return Err(format!("\"{rel}\" is a directory"));
    }
    let bytes = content.len() as u64;
    if bytes > MAX_WRITE_BYTES {
        return Err("content exceeds the 50 MB write limit".into());
    }
    // Ensure the parent directory exists (new subfolders from the agent are fine).
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("could not create parent folder: {e}"))?;
    }
    std::fs::write(&path, content.as_bytes()).map_err(|e| format!("could not write file: {e}"))?;
    Ok(WriteResult {
        ok: true,
        path: path.to_string_lossy().to_string(),
        bytes,
        change: None,
    })
}

/// Apply a Codex-style search/replace edit to a text file: `search` must occur
/// exactly once in the current content; it is replaced with `replace` (empty
/// string deletes the match). Atomic: read → verify → write.
#[tauri::command]
pub async fn edit_file(
    rel: String,
    search: String,
    replace: String,
    review_run: Option<String>,
) -> Result<WriteResult, String> {
    if search.is_empty() {
        return Err("search must be non-empty".into());
    }
    let path = resolve_writable(&rel)?;
    if let Some(run) = review_run {
        let change = crate::edit_review::mutate(scope::root()?, path.clone(), run, |before| {
            let current = before.ok_or("file does not exist")?;
            let count = current.matches(&search).count();
            if count == 0 {
                return Err(
                    "the search text does not appear in the file. Copy it EXACTLY (including indentation and line breaks) from read_project_file; whitespace must match character-for-character."
                        .into(),
                );
            }
            if count > 1 {
                return Err(format!(
                    "the search text occurs {count} times in {rel} — it must occur exactly once; include more surrounding lines to make it unique"
                ));
            }
            Ok(Some(current.replacen(&search, &replace, 1)))
        })?;
        return Ok(WriteResult {
            ok: true,
            bytes: std::fs::metadata(&path).map_err(|e| e.to_string())?.len(),
            path: path.to_string_lossy().into(),
            change: Some(change),
        });
    }
    let current = std::fs::read_to_string(&path)
        .map_err(|_| "could not read the file as UTF-8 text".to_string())?;
    let count = current.matches(&search).count();
    if count == 0 {
        return Err(
            "the search text does not appear in the file (copy it exactly from read_file)".into(),
        );
    }
    if count > 1 {
        return Err(format!(
            "the search text occurs {count} times — it must occur exactly once; include more surrounding lines"
        ));
    }
    let updated = current.replacen(&search, &replace, 1);
    std::fs::write(&path, updated.as_bytes()).map_err(|e| format!("could not write file: {e}"))?;
    Ok(WriteResult {
        ok: true,
        path: path.to_string_lossy().to_string(),
        bytes: updated.len() as u64,
        change: None,
    })
}

/// Delete a file (or an empty directory) inside the workspace.
#[tauri::command]
pub async fn delete_path(rel: String, review_run: Option<String>) -> Result<WriteResult, String> {
    let path = resolve_writable(&rel)?;
    if let Some(run) = review_run {
        let change = crate::edit_review::mutate(scope::root()?, path.clone(), run, |before| {
            if before.is_none() {
                return Err("file does not exist".into());
            }
            Ok(None)
        })?;
        return Ok(WriteResult {
            ok: true,
            path: path.to_string_lossy().into(),
            bytes: 0,
            change: Some(change),
        });
    }
    if path == scope::root()? {
        return Err("cannot delete the workspace root".into());
    }
    if path.is_dir() {
        std::fs::remove_dir(&path)
            .map_err(|e| format!("could not delete folder (is it empty?): {e}"))?;
    } else {
        std::fs::remove_file(&path).map_err(|e| format!("could not delete file: {e}"))?;
    }
    Ok(WriteResult {
        ok: true,
        path: path.to_string_lossy().to_string(),
        bytes: 0,
        change: None,
    })
}

/// Create a directory inside the workspace.
#[tauri::command]
pub async fn make_dir(rel: String) -> Result<WriteResult, String> {
    let path = resolve_writable(&rel)?;
    std::fs::create_dir_all(&path).map_err(|e| format!("could not create folder: {e}"))?;
    Ok(WriteResult {
        ok: true,
        path: path.to_string_lossy().to_string(),
        bytes: 0,
        change: None,
    })
}

/// Resolve a relative path and verify it is writable: inside the workspace,
/// not a forbidden (.env / credential) file, and the mode permits writes.
fn resolve_writable(rel: &str) -> Result<std::path::PathBuf, String> {
    let path = scope::resolve_writable_path(rel)?;
    if path.is_file() || !path.exists() {
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        if scope::is_forbidden_file(&name) {
            return Err(format!(
                "\"{name}\" is not editable: it may contain credentials or environment secrets."
            ));
        }
    }
    Ok(path)
}

/// Review endpoints are called only by explicit user controls, never model tools.
#[tauri::command]
pub async fn list_edit_changes(
    scope_prefix: String,
) -> Result<Vec<crate::edit_review::Change>, String> {
    crate::edit_review::list(&scope::root()?, &scope_prefix)
}
#[tauri::command]
pub async fn review_edits(
    run_id: String,
    ids: Option<Vec<String>>,
    action: String,
) -> Result<(), String> {
    crate::edit_review::review(&scope::root()?, &run_id, ids, &action)
}

// ---------------------------------------------------------------------------
// Command execution with modes + safety checker
// ---------------------------------------------------------------------------

/// Result of running a shell command inside the workspace root.
#[derive(Serialize)]
pub struct CommandResult {
    pub ok: bool,
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    /// Risk classification the checker assigned before running.
    pub risk: String,
    /// True when the user was asked before this command ran.
    pub required_approval: bool,
}

/// Outcome for the FRONTEND: either the command ran, or it needs approval, or
/// it was refused by the checker / mode.
#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CommandGate {
    /// The command already ran (Auto/YOLO + Safe, or after prior approval).
    Ran(CommandResult),
    /// The command was started DETACHED in the background (dev server / watcher);
    /// the agent should keep working and check `background_result` later. The
    /// process is NOT subject to the foreground timeout.
    Background { pid: u32, started: String },
    /// A desktop PTY session; output/input use its opaque scoped handle.
    #[cfg_attr(mobile, allow(dead_code))]
    Session(crate::terminal::TerminalSnapshot),
    /// Ask the user; if they approve, call `run_command(approved: true)`.
    NeedsApproval { risk: String, command: String },
    /// Refused outright.
    Refused { reason: String },
}

/// Spawn a command detached in the background (headless, no console window) and
/// return immediately. The child outlives this call and is NOT killed by the
/// foreground timeout — a long dev server can keep running while the agent
/// continues. Implemented via CREATE_NO_WINDOW (Windows) / setsid (Unix).
async fn command_gate_spawn_background(
    root: std::path::PathBuf,
    command: &str,
    _risk: String,
    _required_approval: bool,
    _timeout_secs: u64,
) -> Result<CommandGate, String> {
    let cmd = command.to_string();
    // Spawn with detached semantics: no console window, no interaction, and
    // (on Windows) DETACHED_PROCESS + CREATE_NO_WINDOW. Output is discarded (a
    // detached process's piped streams would block the caller); the agent
    // verifies effect (e.g. a port responding) instead.
    let _ = &cmd; // borrowed by the platform blocks below

    #[cfg(target_os = "windows")]
    let spawned = {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", &cmd])
            .creation_flags(0x00000008 | 0x08000000) // DETACHED_PROCESS | CREATE_NO_WINDOW
            .current_dir(&root)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
    };
    #[cfg(unix)]
    let spawned = {
        use std::os::unix::process::CommandExt;
        std::process::Command::new("bash")
            .args(["-lc", &cmd])
            .current_dir(&root)
            .process_group(0) // detach into its own process group
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
    };

    let mut child = spawned.map_err(|e| format!("could not spawn background shell: {e}"))?;
    let pid = child.id();
    // Reap the child in the background so it doesn't become a zombie.
    tauri::async_runtime::spawn_blocking(move || {
        let _ = child.wait();
    });
    Ok(CommandGate::Background {
        pid,
        started: command.to_string(),
    })
}

/// Classify a command WITHOUT running it (the frontend shows the risk badge).
///
/// Never fabricates a "Ran" result: this only classifies. A command the gate
/// would allow returns `NeedsApproval` with its risk so the UI invites the user
/// to actually run it; only the real `run_command` returns a `CommandResult`.
#[tauri::command]
pub async fn check_command(mode: String, command: String) -> Result<CommandGate, String> {
    let m = AgentMode::parse(Some(&mode));
    Ok(match safety::gate(m, &command) {
        Decision::Allow => CommandGate::NeedsApproval {
            risk: "safe".into(),
            command,
        },
        Decision::RequireApproval => CommandGate::NeedsApproval {
            risk: safety::classify(&command).risk_string(),
            command,
        },
        Decision::Refuse(reason) => CommandGate::Refused { reason },
    })
}

/// Run one shell command inside the workspace root.
///
/// `approved` must be `true` when the gate said `NeedsApproval` and the user
/// clicked Approve; the gate re-validates and only proceeds for Elevated risk.
#[tauri::command]
pub async fn run_command(
    sessions: State<'_, crate::terminal::TerminalSessions>,
    mode: String,
    command: String,
    approved: Option<bool>,
    timeout_secs: Option<u64>,
    background: Option<bool>,
    working_dir: Option<String>,
    interactive: Option<bool>,
    owner: Option<String>,
    wait_ms: Option<u64>,
) -> Result<CommandGate, String> {
    let m = AgentMode::parse(Some(&mode));
    let risk = if m == AgentMode::Yolo {
        // YOLO deliberately skips command classification as well as the gate.
        crate::agent_mode::Risk::Safe
    } else {
        safety::classify(&command)
    };
    // The model may set a per-command timeout (seconds) so a long build isn't
    // killed too early but a hung command can't run forever. Bounded to a sane
    // range; default 180s.
    let timeout_secs = timeout_secs.unwrap_or(180).clamp(1, 3600);
    let directory = scope::command_directory(working_dir.as_deref().unwrap_or_default())?;

    if interactive.unwrap_or(false) {
        if background.unwrap_or(false) {
            return Err("interactive and background cannot both be true".into());
        }
        #[cfg(any(target_os = "android", target_os = "ios"))]
        {
            let _ = (&sessions, &owner, &wait_ms);
            return Err("Interactive terminals are available only on desktop".into());
        }
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            let approved = approved.unwrap_or(false);
            match crate::terminal::interactive_gate(m, &command) {
                Decision::Refuse(reason) => return Ok(CommandGate::Refused { reason }),
                Decision::RequireApproval if !approved => {
                    return Ok(CommandGate::NeedsApproval {
                        risk: risk.risk_string(),
                        command,
                    })
                }
                _ => {}
            }
            let owner =
                owner.ok_or("Interactive commands require a local account/conversation owner")?;
            let sessions = sessions.inner().clone();
            return tauri::async_runtime::spawn_blocking(move || {
                sessions.start(
                    owner,
                    directory,
                    command,
                    risk.risk_string(),
                    approved,
                    timeout_secs,
                    wait_ms.unwrap_or(1000),
                )
            })
            .await
            .map_err(|e| format!("Terminal startup failed: {e}"))?
            .map(CommandGate::Session);
        }
    }

    // Foreground (default) vs detached background runner.
    macro_rules! execute {
        ($approved_now:expr) => {
            if background.unwrap_or(false) {
                command_gate_spawn_background(
                    directory,
                    &command,
                    risk.risk_string(),
                    $approved_now,
                    timeout_secs,
                )
                .await
            } else {
                run_in_directory(
                    directory,
                    &command,
                    risk.risk_string(),
                    $approved_now,
                    timeout_secs,
                )
                .await
            }
        };
    }

    match safety::gate(m, &command) {
        Decision::Allow => execute!(false),
        Decision::RequireApproval => {
            // Explicit human approval unlocks any non-refused command. A Safe
            // command that merely wasn't on the auto allowlist (so it asked)
            // must run after the user approves — the OLD condition only ran
            // Elevated commands, silently dropping approved safe ones and
            // showing "the command requires user approval and was not run".
            if approved.unwrap_or(false) {
                execute!(true)
            } else {
                Ok(CommandGate::NeedsApproval {
                    risk: risk.risk_string(),
                    command,
                })
            }
        }
        Decision::Refuse(reason) => Ok(CommandGate::Refused { reason }),
    }
}

/// Polling output never writes input or restarts a command.
#[tauri::command]
pub async fn read_command(
    sessions: State<'_, crate::terminal::TerminalSessions>,
    owner: String,
    session_id: String,
    cursor: Option<u64>,
    wait_ms: Option<u64>,
) -> Result<crate::terminal::TerminalSnapshot, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (sessions, owner, session_id, cursor, wait_ms);
        Err("Interactive terminals are available only on desktop".into())
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let root = scope::root()?;
        let sessions = sessions.inner().clone();
        tauri::async_runtime::spawn_blocking(move || {
            sessions.read(
                &owner,
                &root,
                &session_id,
                cursor.unwrap_or(0),
                wait_ms.unwrap_or(1000),
            )
        })
        .await
        .map_err(|e| format!("Terminal read failed: {e}"))?
    }
}

/// Each complete input line is independently approved and classified; approval
/// to open SSH is not blanket permission to execute arbitrary remote commands.
#[tauri::command]
pub async fn write_command_input(
    sessions: State<'_, crate::terminal::TerminalSessions>,
    owner: String,
    session_id: String,
    mode: String,
    input: String,
    approved: Option<bool>,
    cursor: Option<u64>,
    wait_ms: Option<u64>,
) -> Result<CommandGate, String> {
    crate::terminal::validate_input(&input)?;
    let mode = AgentMode::parse(Some(&mode));
    match crate::terminal::interactive_gate(mode, &input) {
        Decision::Refuse(reason) => return Ok(CommandGate::Refused { reason }),
        Decision::RequireApproval if !approved.unwrap_or(false) => {
            return Ok(CommandGate::NeedsApproval {
                risk: safety::classify(&input).risk_string(),
                command: input,
            })
        }
        _ => {}
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (sessions, owner, session_id, cursor, wait_ms);
        Err("Interactive terminals are available only on desktop".into())
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let root = scope::root()?;
        let sessions = sessions.inner().clone();
        tauri::async_runtime::spawn_blocking(move || {
            sessions.write(
                &owner,
                &root,
                &session_id,
                &input,
                cursor.unwrap_or(0),
                wait_ms.unwrap_or(1000),
            )
        })
        .await
        .map_err(|e| format!("Terminal input failed: {e}"))?
        .map(CommandGate::Session)
    }
}

/// Type printable text into a PTY without submitting it. This supports editor
/// buffers while keeping terminal escape/control sequences behind explicit keys.
#[tauri::command]
pub async fn write_terminal_text(
    sessions: State<'_, crate::terminal::TerminalSessions>,
    owner: String,
    session_id: String,
    mode: String,
    text: String,
    approved: Option<bool>,
    cursor: Option<u64>,
    wait_ms: Option<u64>,
) -> Result<CommandGate, String> {
    crate::terminal::validate_terminal_text(&text)?;
    let mode = AgentMode::parse(Some(&mode));
    match crate::terminal::interactive_gate(mode, &text) {
        Decision::Refuse(reason) => return Ok(CommandGate::Refused { reason }),
        Decision::RequireApproval if !approved.unwrap_or(false) => {
            return Ok(CommandGate::NeedsApproval {
                risk: safety::classify(&text).risk_string(),
                command: format!("Type {} characters in terminal", text.chars().count()),
            })
        }
        _ => {}
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (sessions, owner, session_id, cursor, wait_ms);
        Err("Interactive terminals are available only on desktop".into())
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let root = scope::root()?;
        let sessions = sessions.inner().clone();
        tauri::async_runtime::spawn_blocking(move || {
            sessions.write_text(
                &owner,
                &root,
                &session_id,
                &text,
                cursor.unwrap_or(0),
                wait_ms.unwrap_or(1000),
            )
        })
        .await
        .map_err(|e| format!("Terminal text input failed: {e}"))?
        .map(CommandGate::Session)
    }
}

/// Press one named key from the PTY's small allowlist. No arbitrary escape
/// sequences or raw control bytes can be injected through this command.
#[tauri::command]
pub async fn press_terminal_key(
    sessions: State<'_, crate::terminal::TerminalSessions>,
    owner: String,
    session_id: String,
    mode: String,
    key: String,
    approved: Option<bool>,
    cursor: Option<u64>,
    wait_ms: Option<u64>,
) -> Result<CommandGate, String> {
    crate::terminal::terminal_key_bytes(&key)?;
    let mode = AgentMode::parse(Some(&mode));
    let action = format!("terminal key {key}");
    match crate::terminal::interactive_gate(mode, &action) {
        Decision::Refuse(reason) => return Ok(CommandGate::Refused { reason }),
        Decision::RequireApproval if !approved.unwrap_or(false) => {
            return Ok(CommandGate::NeedsApproval {
                risk: safety::classify(&action).risk_string(),
                command: action,
            })
        }
        _ => {}
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (sessions, owner, session_id, cursor, wait_ms);
        Err("Interactive terminals are available only on desktop".into())
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let root = scope::root()?;
        let sessions = sessions.inner().clone();
        tauri::async_runtime::spawn_blocking(move || {
            sessions.write_key(
                &owner,
                &root,
                &session_id,
                &key,
                cursor.unwrap_or(0),
                wait_ms.unwrap_or(1000),
            )
        })
        .await
        .map_err(|e| format!("Terminal key input failed: {e}"))?
        .map(CommandGate::Session)
    }
}

/// Stops only a process tree created by this session manager; never accepts a PID.
#[tauri::command]
pub async fn stop_command(
    sessions: State<'_, crate::terminal::TerminalSessions>,
    owner: String,
    session_id: String,
    cursor: Option<u64>,
) -> Result<crate::terminal::TerminalSnapshot, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (sessions, owner, session_id, cursor);
        Err("Interactive terminals are available only on desktop".into())
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let root = scope::root()?;
        let sessions = sessions.inner().clone();
        tauri::async_runtime::spawn_blocking(move || {
            sessions.stop(&owner, &root, &session_id, cursor.unwrap_or(0))
        })
        .await
        .map_err(|e| format!("Terminal stop failed: {e}"))?
    }
}

/// Local lifecycle cleanup, not a model tool. Called on logout/account changes.
#[tauri::command]
pub async fn close_command_sessions(
    sessions: State<'_, crate::terminal::TerminalSessions>,
) -> Result<(), String> {
    let sessions = sessions.inner().clone();
    tauri::async_runtime::spawn_blocking(move || sessions.close_all())
        .await
        .map_err(|e| e.to_string())
}

async fn run_in_directory(
    root: std::path::PathBuf,
    command: &str,
    risk: String,
    required_approval: bool,
    timeout_secs: u64,
) -> Result<CommandGate, String> {
    let cmd = command.to_string();
    // Run the shell with a hard wall-clock timeout and bounded output. A hung
    // process (a dev server, a command awaiting stdin, a network-hanging install)
    // must never pin a blocking thread forever or leak a child. The child is
    // killed by the timeout thread below.
    let output = tauri::async_runtime::spawn_blocking(move || {
        let mut child = {
            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                // PowerShell covers both classic and modern commands on Windows.
                // CREATE_NO_WINDOW (0x08000000) stops the child from popping a
                // console window over the user's work — output is piped anyway,
                // so there is nothing to show in a window.
                std::process::Command::new("powershell")
                    .args(["-NoProfile", "-NonInteractive", "-Command", &cmd])
                    .creation_flags(0x08000000) // CREATE_NO_WINDOW
                    .current_dir(&root)
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::piped())
                    .spawn()
            }
            #[cfg(not(target_os = "windows"))]
            {
                std::process::Command::new("bash")
                    .args(["-lc", &cmd])
                    .current_dir(&root)
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::piped())
                    .spawn()
            }
        }
        .map_err(|e| format!("could not spawn the shell: {e}"))?;

        // A dedicated thread drains stdout+stderr into bounded buffers while the
        // main thread waits with a timeout, so endless-output commands cannot OOM
        // the process and a hung command is killed after SHELL_TIMEOUT.
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        const DATA_CAP: usize = 64 * 1024;
        let out_handle = spawn_drain(stdout, DATA_CAP);
        let err_handle = spawn_drain(stderr, DATA_CAP);

        let timeout = std::time::Duration::from_secs(timeout_secs);
        let deadline = std::time::Instant::now() + timeout;
        let status = loop {
            match child.try_wait() {
                Ok(Some(st)) => break st,
                Ok(None) => {
                    if std::time::Instant::now() >= deadline {
                        let _ = child.kill();
                        let _ = child.wait(); // reap
                        return Err(format!(
                            "command timed out and was terminated ({}s limit)",
                            timeout_secs
                        ));
                    }
                    std::thread::sleep(std::time::Duration::from_millis(50));
                }
                Err(e) => return Err(format!("could not wait for the shell process: {e}")),
            }
        };
        let stdout = out_handle.join().unwrap_or_default();
        let stderr = err_handle.join().unwrap_or_default();
        Ok((status, stdout, stderr))
    })
    .await
    .map_err(|e| format!("command execution failed: {e}"))?
    .map_err(|e| e)?;

    let (status, stdout_bytes, stderr_bytes) = output;
    let stdout = String::from_utf8_lossy(&stdout_bytes).into_owned();
    let stderr = String::from_utf8_lossy(&stderr_bytes).into_owned();
    let exit_code = status.code();

    Ok(CommandGate::Ran(CommandResult {
        ok: status.success(),
        exit_code,
        stdout,
        stderr,
        risk,
        required_approval,
    }))
}

/// Drain to EOF even when the display limit is reached. Closing the pipe early
/// can break the child, and the final lines often contain the actual failure.
fn spawn_drain<R: std::io::Read + Send + 'static>(
    mut pipe: Option<R>,
    cap: usize,
) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let Some(mut pipe) = pipe.take() else {
            return Vec::new();
        };
        let head_limit = cap / 2;
        let tail_limit = cap - head_limit;
        let mut head = Vec::new();
        let mut tail = std::collections::VecDeque::<u8>::new();
        let mut chunk = [0u8; 8192];
        let mut omitted = 0u64;
        loop {
            match pipe.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    let take = n.min(head_limit - head.len());
                    head.extend_from_slice(&chunk[..take]);
                    tail.extend(&chunk[take..n]);
                    let excess = tail.len().saturating_sub(tail_limit);
                    tail.drain(..excess);
                    omitted += excess as u64;
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        if omitted > 0 {
            head.extend_from_slice(format!("\n… ({omitted} bytes omitted) …\n").as_bytes());
        }
        head.extend(tail);
        head
    })
}

#[cfg(test)]
mod command_output_tests {
    use super::spawn_drain;
    use std::io::Cursor;

    #[test]
    fn keeps_complete_short_output_and_the_final_diagnostic_of_large_logs() {
        let drain = |input: Vec<u8>| spawn_drain(Some(Cursor::new(input)), 64).join().unwrap();
        assert_eq!(drain(vec![b'x'; 64]), vec![b'x'; 64]);
        let input = format!("start{}SyntaxError: missing quote", "x".repeat(600_000));
        let log = String::from_utf8(drain(input.into_bytes())).unwrap();
        assert!(log.starts_with("start"));
        assert!(log.contains("bytes omitted"));
        assert!(log.ends_with("SyntaxError: missing quote"));
        assert!(log.len() < 128);
    }
}

impl crate::agent_mode::Risk {
    fn risk_string(&self) -> String {
        match self {
            crate::agent_mode::Risk::Safe => "safe".into(),
            crate::agent_mode::Risk::Elevated => "elevated".into(),
            crate::agent_mode::Risk::Dangerous => "dangerous".into(),
        }
    }
}

// ---------------------------------------------------------------------------
// Model Context Protocol (MCP) commands.
// ---------------------------------------------------------------------------

/// Read persisted configuration, including load errors instead of hiding them.
#[tauri::command]
pub async fn get_mcp_config(app: tauri::AppHandle) -> Result<Vec<crate::mcp::McpConfig>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let st = app.state::<crate::McpState>();
        let _manager = st.manager.lock().map_err(|_| "MCP manager lock failed")?;
        let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
        crate::mcp::load_config(Some(&dir))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn set_mcp_config(
    app: tauri::AppHandle,
    configs: Vec<crate::mcp::McpConfig>,
) -> Result<crate::mcp::McpSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::mcp::validate(&configs)?;
        let st = app.state::<crate::McpState>();
        let mut manager = st.manager.lock().map_err(|_| "MCP manager lock failed")?;
        let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
        crate::mcp::save_config(Some(&dir), &configs)?;
        *st.config
            .lock()
            .map_err(|_| "MCP configuration lock failed")? = configs.clone();
        Ok(manager.refresh(&configs))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn refresh_mcp_servers(app: tauri::AppHandle) -> Result<crate::mcp::McpSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let st = app.state::<crate::McpState>();
        let mut manager = st.manager.lock().map_err(|_| "MCP manager lock failed")?;
        let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
        let configs = crate::mcp::load_config(Some(&dir))?;
        *st.config
            .lock()
            .map_err(|_| "MCP configuration lock failed")? = configs.clone();
        Ok(manager.refresh(&configs))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_mcp_status(app: tauri::AppHandle) -> Result<crate::mcp::McpSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let st = app.state::<crate::McpState>();
        let manager = st.manager.lock().map_err(|_| "MCP manager lock failed")?;
        Ok(manager.snapshot())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mcp_request(
    app: tauri::AppHandle,
    server: String,
    method: String,
    params: serde_json::Value,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // Validate and clone the target server's session Arc out of the manager
        // lock, then run the RPC WITHOUT holding it: each server serializes on
        // its own session lock, so a slow call on one server never blocks
        // another server, status, or config commands.
        let st = app.state::<crate::McpState>();
        let server_session = {
            let mut manager = st.manager.lock().map_err(|_| "MCP manager lock failed")?;
            manager.begin_request(&server, &method, &params)?
        };
        let result = server_session.request(&server, &method, params);
        let mut manager = st.manager.lock().map_err(|_| "MCP manager lock failed")?;
        manager.finish_request(&server, &result);
        result
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_mcp_tools(app: tauri::AppHandle) -> Result<Vec<crate::mcp::McpToolInfo>, String> {
    Ok(get_mcp_status(app).await?.tools)
}

#[tauri::command]
pub async fn call_mcp_tool(
    app: tauri::AppHandle,
    server_tool: String,
    args: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let (server, tool) = server_tool
        .split_once("::")
        .ok_or("Tool name must be server::tool")?;
    mcp_request(
        app,
        server.into(),
        "tools/call".into(),
        serde_json::json!({"name":tool,"arguments":args}),
    )
    .await
}

// ---------------------------------------------------------------------------
// Native save / clipboard bridge.
//
// The webview's own download and image-copy paths are unreliable in a Tauri
// shell: `a[download]` clicks hit wry's silent download handler (WebView2
// downloads with no UI, so buttons appear dead), `window.open` fallbacks are
// denied outright, and Android's WebView cannot write images to the async
// clipboard. These two commands give the frontend a real OS save dialog and a
// real OS clipboard write. They receive data, not paths — no filesystem scope
// is involved; the user picks the destination in the dialog.

/// Base64-decode helper. `base64` is already in the dependency tree.
fn decode_base64(data: &str) -> Result<Vec<u8>, String> {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD
        .decode(data.trim())
        .map_err(|e| format!("invalid base64 payload: {e}"))
}

/// Show the OS save dialog for `file_name` and write the decoded payload to the
/// chosen location. Returns `Ok(true)` when saved, `Ok(false)` when the user
/// cancelled the dialog.
///
/// The dialog result is kept as a `tauri_plugin_fs::FilePath` (NOT converted to
/// a path): on Android `ACTION_CREATE_DOCUMENT` yields a `content://` URI which
/// has no filesystem path, so the write goes through the fs plugin — its Android
/// side resolves content URIs, its desktop side is a plain file write.
#[tauri::command]
pub async fn save_data_file(
    app: tauri::AppHandle,
    file_name: String,
    data_base64: String,
) -> Result<bool, String> {
    use tauri_plugin_fs::FilePath;

    let bytes = decode_base64(&data_base64)?;

    // Dialog + IO must not run on the main thread (dialogs deadlock there on
    // desktop); keep the wait bounded and cancellable.
    let handle = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<bool, String> {
        use std::io::Write;
        use tauri_plugin_dialog::DialogExt;
        use tauri_plugin_fs::FsExt;

        let (tx, rx) = std::sync::mpsc::channel::<Option<FilePath>>();
        let file_name_for_cb = file_name.clone();
        handle
            .dialog()
            .file()
            .add_filter("All files", &["*"])
            .set_file_name(file_name_for_cb)
            .save_file(move |file_path| {
                let _ = tx.send(file_path);
            });

        let picked = rx
            .recv_timeout(std::time::Duration::from_secs(600))
            .map_err(|_| "save dialog closed".to_string())?;
        let Some(path) = picked else {
            return Ok(false); // user cancelled
        };

        let mut opts = tauri_plugin_fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        let mut file = handle
            .fs()
            .open(path, opts)
            .map_err(|e| format!("cannot open the chosen file: {e}"))?;
        file.write_all(&bytes)
            .map_err(|e| format!("cannot write the file: {e}"))?;
        file.flush()
            .map_err(|e| format!("cannot finish writing the file: {e}"))?;
        Ok(true)
    })
    .await
    .map_err(|e| format!("save task failed: {e}"))?;
    result
}

/// Copy a raw RGBA image to the OS clipboard (desktop). Android/iOS clipboards
/// cannot hold images, so mobile returns the explicit "not supported" error the
/// frontend maps to an explanatory toast.
#[tauri::command]
pub async fn copy_image_to_clipboard(
    app: tauri::AppHandle,
    rgba: String,
    width: u32,
    height: u32,
) -> Result<(), String> {
    // Canvas-produced RGBA for an N×N image must be exactly N*N*4 bytes.
    let bytes = decode_base64(&rgba)?;
    let expected = (width as usize) * (height as usize) * 4;
    if bytes.len() != expected {
        return Err(format!(
            "image payload is {} bytes but {}x{} RGBA is {} bytes",
            bytes.len(),
            width,
            height,
            expected
        ));
    }

    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (&app, &bytes);
        Err("the system clipboard cannot hold images on this device".to_string())
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        use tauri_plugin_clipboard_manager::ClipboardExt;
        let image = tauri::image::Image::new_owned(bytes, width, height);
        app.clipboard()
            .write_image(&image)
            .map_err(|e| format!("cannot write to the clipboard: {e}"))
    }
}
