//! Tauri commands: the surface the React frontend calls. Every filesystem
//! command goes through the workspace scope in [`crate::scope`]; nothing here
//! grants access directly.

use serde::Serialize;
use tauri::State;

use crate::scope;
use crate::tree::{self, TreeNode};
use crate::WorkspaceState;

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

/// Open the native directory picker and set the selection as the workspace.
///
/// Uses the `tauri-plugin-dialog` so the picker is the OS-native one. The
/// chosen path is canonicalized and stored as the root; every later command is
/// scoped to it. Returns the workspace info, or `None` when the user cancels.
#[tauri::command]
pub async fn open_folder(app: tauri::AppHandle) -> Result<Option<WorkspaceInfo>, String> {
    use tauri_plugin_dialog::DialogExt;

    // The dialog callback drives the result through a channel; the bounded
    // wait runs on a blocking thread so the async runtime is never pinned.
    // `pick_folder` yields Option<Result<PathBuf, _>>: None = cancelled,
    // Some(Err) = the plugin could not resolve the selection.
    let (tx, rx) = std::sync::mpsc::channel::<Option<Result<std::path::PathBuf, String>>>();
    app.dialog()
        .file()
        .pick_folder(move |folder| {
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
    Ok(Some(workspace_info_from(&canonical)))
}

/// Keep the given path as the current workspace (used when restoring a prior
/// selection). The path is canonicalized and must be a directory.
#[tauri::command]
pub async fn set_workspace(path: String) -> Result<WorkspaceInfo, String> {
    let canonical = scope::set_root(std::path::Path::new(&path))?;
    Ok(workspace_info_from(&canonical))
}

/// Information about the current workspace (name + full path).
#[tauri::command]
pub async fn get_workspace(state: State<'_, WorkspaceState>) -> Result<Option<WorkspaceInfo>, String> {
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
pub async fn run_project_tool(name: String, args: serde_json::Value) -> Result<ToolEnvelope, String> {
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
            crate::tools::list_project_files(dir)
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
        "get_project_info" => match scope::root() {
            Ok(root) => {
                let name = root
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_else(|| "project".to_string());
                Ok(serde_json::to_value(crate::discovery::project_info(&root, &name))
                    .unwrap_or(serde_json::Value::Null))
            }
            Err(e) => Err(e),
        },
        _ => Err(format!("unknown tool \"{name}\"")),
    };
    match result {
        Ok(value) => ToolEnvelope { ok: true, result: Some(value), error: None },
        Err(e) => ToolEnvelope { ok: false, result: None, error: Some(e) },
    }
}
