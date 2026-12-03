//! Desktop write/exec agent tools (Workspace / Tauri).
//!
//! These four tools execute client-side inside the Tauri desktop shell and are
//! gated there by the agent permission mode (Plan/Ask/Auto/Yolo) plus the Rust
//! command safety checker. They are intercepted by `LOCAL_DATA_TOOLS` in
//! `chat/stream.rs` and offered only on stateless turns carrying the desktop
//! workspace context marker.

use crate::tools::definitions::task_management::local_only_run;
use crate::tools::registry::{ToolExecution, ToolRegistry};

use super::params;

/// Tool IDs for the desktop agent write/exec tools.
pub const DESKTOP_AGENT_TOOLS: &[&str] =
    &["create_file", "edit_file", "delete_file", "run_command"];

/// Register the desktop agent tools with schemas the model can call.
pub fn register(reg: &mut ToolRegistry) {
    reg.register(ToolExecution {
        id: "create_file",
        display_name: "Create file",
        description:
            "Create a NEW text file inside the opened desktop project with complete final content (UTF-8, up to 50 MB). Fails if the file already exists — use edit_file for existing files. .env and credential files are refused.",
        params: vec![
            params::string("path", "relative file path inside the project (e.g. src/main.rs)", true),
            params::string("content", "the COMPLETE final content of the new file", true),
        ],
        timeout: std::time::Duration::from_secs(30),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "edit_file",
        display_name: "Edit file",
        description:
            "Make a TARGETED edit to an existing file in the opened desktop project by replacing one exact piece of text with another. `search` must occur EXACTLY ONCE — copy it verbatim from read_project_file. Pass an empty `replace` to delete the matched text.",
        params: vec![
            params::string("path", "relative file path inside the project", true),
            params::string("search", "the exact text to find (must occur exactly once)", true),
            params::string("replace", "the replacement text; empty string deletes the match", true),
        ],
        timeout: std::time::Duration::from_secs(30),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "delete_file",
        display_name: "Delete file",
        description:
            "Delete a file (or empty directory) inside the opened desktop project. ALWAYS requires explicit user approval regardless of the permission mode.",
        params: vec![params::string(
            "path",
            "relative path inside the project to delete",
            true,
        )],
        timeout: std::time::Duration::from_secs(30),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "run_command",
        display_name: "Run command",
        description:
            "Run one shell command inside the opened desktop project (PowerShell on Windows, bash elsewhere), headless (no console window). The command ALWAYS runs under a hard wall-clock timeout and is auto-killed if it outlives it. Set `timeout_secs` to bound long-running builds (default 180s, max 3600s); set it large enough that a real build/test finishes but small enough that a hung command is killed promptly. Governed by the user's permission mode: in Ask mode every command asks first; in Auto mode a safety reviewer decides (safe build/test/status commands run automatically, risky ones ask, DANGEROUS ones are blocked). Prefer safe, read-only commands. If the command may run long, consider background=true.",
        params: vec![
            params::string("command", "the shell command to run inside the project root", true),
            params::string("shell", "informational hint: powershell | bash | cmd | auto (the platform default is used)", false),
            params::integer("timeout_secs", "kill the command if it runs this many seconds (default 180, max 3600)", false, 180),
            params::boolean("background", "run detached in the background and return immediately (for long dev servers / watchers); the result is delivered separately", false),
        ],
        timeout: std::time::Duration::from_secs(120),
        run: local_only_run,
    });
}
