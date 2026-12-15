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
pub const DESKTOP_AGENT_TOOLS: &[&str] = &[
    "create_file",
    "edit_file",
    "delete_file",
    "run_command",
    "read_command",
    "write_command_input",
    "stop_command",
    "make_dir",
];

/// Register the desktop agent tools with schemas the model can call.
pub fn register(reg: &mut ToolRegistry) {
    reg.register(ToolExecution {
        id: "create_file",
        display_name: "Create file",
        description:
            "Create a NEW text file inside the opened desktop project with complete final content (UTF-8, up to 50 MB). Fails if the file already exists — use edit_file for existing files, and .env / credential files are refused. Supply the FULL final content in one call (never a partial skeleton) and use a real relative `path` under the project root (e.g. \"src/util.ts\"). For larger work, prefer building with edit_file once the file exists.",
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
            "Make a TARGETED edit to an existing file by replacing one exact piece of text with another. WORKFLOW — always: (1) read_project_file the file first so `search` is the file's CURRENT text, copied VERBATIM; (2) include enough surrounding lines that `search` is UNIQUE; (3) set `search` to the old text and `replace` to the new text. REQUIREMENTS: `search` must occur EXACTLY ONCE in the file. If it errors ('occurs 0 times' / 'occurs N times'), do NOT retry blindly — read the file again to see the actual current text and re-run edit_file with an exact, unique search block. Pass an empty `replace` (\"\") to delete the matched text. Verify afterwards with read_project_file.",
        params: vec![
            params::string("path", "relative file path inside the project", true),
            params::string("search", "the exact current text to find and replace (must occur exactly once; copy verbatim from read_project_file)", true),
            params::string("replace", "the replacement text; pass \"\" to delete the match", true),
        ],
        timeout: std::time::Duration::from_secs(30),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "delete_file",
        display_name: "Delete file",
        description:
            "Delete a file (or an empty directory) inside the opened desktop project. ALWAYS requires explicit user approval regardless of the permission mode — the user always confirms first. Use delete_file only when you are sure the target is no longer wanted.",
        params: vec![params::string(
            "path",
            "relative path inside the project to delete",
            true,
        )],
        timeout: std::time::Duration::from_secs(30),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "make_dir",
        display_name: "Make directory",
        description:
            "Create a new directory (and any missing parents) inside the opened desktop project, e.g. \"src/components\". Use this BEFORE create_file when the target folder does not exist yet, instead of forcing the model to write files into a missing parent or run a shell `mkdir`. Fails outside the workspace scope and for forbidden paths. The result returns the created path.",
        params: vec![params::string(
            "path",
            "relative directory path inside the project to create (e.g. src/components)",
            true,
        )],
        timeout: std::time::Duration::from_secs(30),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "run_command",
        display_name: "Run command",
        description:
            "Run one shell command inside the opened desktop project (PowerShell on Windows, bash elsewhere), headless (no console window). The command ALWAYS runs under a hard wall-clock timeout and is auto-killed if it outlives it. Set `timeout_secs` to bound long-running builds (default 180s, max 3600s); set it large enough that a real build/test finishes but small enough that a hung command is killed promptly. Governed by the user's permission mode: in Ask mode every command asks first; in Auto mode a safety reviewer decides (safe build/test/status commands run automatically, risky ones ask, DANGEROUS ones are blocked). Prefer safe, read-only commands. Before running a build or test, inspect the project manifests and run from the correct package directory: this tool starts in the opened project root, not the directory of a previously read file. Use an explicit cd / Set-Location or the package manager's directory flag for nested packages. A failed command returns ok=false, exit_code, stdout and stderr; inspect those fields, correct recoverable directory/syntax/dependency/test problems, and continue the requested work rather than treating one failed attempt as completion. Use background=true only for an intentional long-running server or watcher; it does not verify a build or test.",
        params: vec![
            params::string("command", "the shell command to run inside the project root", true),
            params::string("shell", "informational hint: powershell | bash | cmd | auto (the platform default is used)", false),
            params::integer("timeout_secs", "kill the command if it runs this many seconds (default 180, max 3600)", false, 180),
            params::boolean("background", "run detached in the background and return immediately (for long dev servers / watchers); the result is delivered separately", false),
        ],
        timeout: std::time::Duration::from_secs(3700),
        run: local_only_run,
    });
}
