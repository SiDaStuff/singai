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
            "List files and subdirectories in the opened desktop project (bounded, gitignore-aware). Omit `dir` or pass \"\" for the project root.",
        params: vec![params::string(
            "dir",
            "relative directory path inside the project (empty string for root)",
            false,
        )],
        timeout: std::time::Duration::from_secs(15),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "read_project_file",
        display_name: "Read project file",
        description:
            "Read a UTF-8 text source file inside the opened desktop project (bounded to 40 KB / 1,000 lines; .env and secret files are refused).",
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
            "Search text files in the opened desktop project for a literal substring pattern (bounded to 40 matches, skips binaries and secrets).",
        params: vec![params::string(
            "pattern",
            "case-insensitive substring to search for across project source files",
            true,
        )],
        timeout: std::time::Duration::from_secs(15),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "get_project_structure",
        display_name: "Get project structure",
        description:
            "Return a bounded directory tree overview (up to 3 levels deep, gitignore-aware) of the opened desktop project.",
        params: vec![],
        timeout: std::time::Duration::from_secs(15),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "get_project_info",
        display_name: "Get project info",
        description:
            "Inspect manifests, languages, frameworks, source directories, and entry points of the opened desktop project.",
        params: vec![],
        timeout: std::time::Duration::from_secs(15),
        run: local_only_run,
    });
}
