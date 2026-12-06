//! Read-only desktop project intelligence tools (Workspace / Tauri).
//!
//! These five tools execute client-side inside the Tauri desktop shell
//! (`workspace/src-tauri/src/tools.rs`), strictly scoped to the folder the user
//! explicitly opened (`.env` and credentials are refused upstream).
//!
//! They are intercepted by `LOCAL_DATA_TOOLS` in `chat/stream.rs` and offered
//! only on stateless turns that carry an active desktop workspace context.

use crate::tools::definitions::task_management::local_only_run;
use crate::tools::registry::{ToolExecution, ToolRegistry};

use super::params;

/// Tool IDs for the five read-only desktop project tools.
pub const DESKTOP_PROJECT_TOOLS: &[&str] = &[
    "list_project_files",
    "read_project_file",
    "search_project_files",
    "get_project_structure",
    "get_project_info",
];

/// Register the desktop project tools with schemas the model can call.
pub fn register(reg: &mut ToolRegistry) {
    reg.register(ToolExecution {
        id: "list_project_files",
        display_name: "List project files",
        description:
            "List files and subdirectories in the opened desktop project (bounded, gitignore-aware). This is the FIRST tool to call when you need to find files: pass a `dir` like \"src\" to see that folder, or omit it (or pass \"\") to see the project root. Pass `depth` (1-4) to expand subdirectories in the same call (depth 1 = just this folder, the default). Use it repeatedly to drill down — it is cheap and its results stay valid for the whole turn. The output tells you paths (use them verbatim as `path` in read_project_file / create_file / edit_file) and highlights CODE and config files; build output, secrets, and binaries are hidden on purpose.",
        params: vec![
            params::string(
                "dir",
                "relative directory path inside the project (e.g. \"src\", \"backend/src\"; empty string or omitted = project root)",
                false,
            ),
            params::integer("depth", "maximum dir depth to expand recursively (1 = only this dir; default 1; max 4)", false, 1),
        ],
        timeout: std::time::Duration::from_secs(15),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "read_project_file",
        display_name: "Read project file",
        description:
            "Read a UTF-8 text source file inside the opened desktop project (bounded to the first 40 KB / 1,000 lines; .env and secret files are refused). Use the `path` verbatim from list_project_files or get_project_structure — never guess a path. The result returns 1-based line numbers (`lines[0]` is line 1) and a `truncated` flag: when `truncated` is true, the file is longer than one read, so explore the rest with search_project_files or plan a targeted edit (you almost never need the whole file). Read the file BEFORE editing it so you know the exact current text for edit_file.",
        params: vec![params::string(
            "path",
            "relative file path inside the project (e.g. src/main.rs)",
            true,
        )],
        timeout: std::time::Duration::from_secs(15),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "search_project_files",
        display_name: "Search project files",
        description:
            "Search text files in the opened desktop project for a literal substring pattern (case-insensitive, bounded to 40 matches; skips binaries and secrets). Use this to find symbols, functions, imports, or where a string appears without reading whole files. Keep the pattern a short quoted substring (e.g. \"create_artifact\") rather than full regex. If a search returns nothing, try a shorter or more general fragment — the match is a substring, so \"overrid\" finds \"override\" and \"overrides\".",
        params: vec![params::string(
            "pattern",
            "case-insensitive substring to search for across project source files (short is better)",
            true,
        )],
        timeout: std::time::Duration::from_secs(15),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "get_project_structure",
        display_name: "Get project structure",
        description:
            "Return a bounded directory tree overview (up to 3 levels deep, gitignore-aware) of the opened desktop project. This is the fastest way to see the whole layout at a glance when you first open a project — call it ONCE before diving in, then use list_project_files on the folders that matter. Dirs are shown with their children; files with their relative `rel` path.",
        params: vec![],
        timeout: std::time::Duration::from_secs(15),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "get_project_info",
        display_name: "Get project info",
        description:
            "Summarize the opened desktop project: its languages, frameworks, package manager, likely entry points, source directories, manifests, and readable-file count. Call this ONCE when a project opens so you know the stack and where the code lives before you start reading files. Guides which languages/extensions to expect.",
        params: vec![],
        timeout: std::time::Duration::from_secs(15),
        run: local_only_run,
    });
}
