//! Desktop write/exec agent tools (Workspace / Tauri).
//!
//! Project and terminal tools execute client-side inside the Tauri desktop shell and are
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
    "start_terminal",
    "ssh_connect",
    "read_command",
    "write_command_input",
    "write_terminal_text",
    "press_terminal_key",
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
            params::string("search", "old text copied character-for-character from the latest read_project_file result, including spaces and line breaks; add adjacent lines until unique; on 0/multiple matches, reread and rebuild the call", true),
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
            "Run one shell command inside the opened desktop project (PowerShell on Windows, bash elsewhere), headless (no console window). The command ALWAYS runs under a hard wall-clock timeout and is auto-killed if it outlives it. Set `timeout_secs` to bound long-running builds (default 180s, max 3600s). Ask mode requests approval; Auto mode uses command safety review and the native gate; YOLO mode skips command review, classification, and approval prompts, and runs directly with the user's OS permissions, including sudo when available. Plan mode never runs commands. Before a build or test, inspect project manifests and run from the correct package directory; this starts in the opened project root. A failed command returns ok=false, exit_code, stdout and stderr; inspect those fields and continue recoverable work. Use background=true only for an intentional long-running server or watcher.",
        params: vec![
            params::string("command", "the shell command to run inside the project root", true),
            params::string("shell", "informational hint: powershell | bash | cmd | auto (the platform default is used)", false),
            params::integer("timeout_secs", "kill the command if it runs this many seconds (default 180, max 3600)", false, 180),
            params::boolean("background", "run detached in the background and return immediately (for long dev servers / watchers); the result is delivered separately", false),
        ],
        timeout: std::time::Duration::from_secs(3700),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "start_terminal",
        display_name: "Start interactive terminal",
        description: "Start a bounded interactive PTY inside the opened Workspace project. Pass a command such as python -i, bash, or another process that reads from a terminal. The result returns session_id and initial output. Use read_command to fetch output, write_command_input to submit one shell line, write_terminal_text to type text without submitting it, press_terminal_key for supported keys, and stop_command when finished. Each input is permission-gated independently. For SSH, use ssh_connect so host and username are validated and the user's OpenSSH keys/agent are used. Never send passwords, private keys, or passphrases.",
        params: vec![
            params::string("command", "command to launch inside the interactive terminal", true),
            params::integer("timeout_secs", "maximum session lifetime (default 1800, max 3600)", false, 1800),
        ],
        timeout: std::time::Duration::from_secs(3700),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "ssh_connect",
        display_name: "Connect over SSH",
        description: "Open an interactive SSH terminal to a host using the user's existing OpenSSH configuration, keys, and ssh-agent, with strict known-host checking. Provide a DNS hostname or IPv4 address, username, and optional port. Input follows the selected mode; YOLO connects and sends terminal input without command checks or approval prompts. Do not pass passwords, key contents, or passphrases. If the host key is unknown, stop and ask the user to verify and add it through their normal SSH setup. If the server asks for a password or key passphrase, stop and ask the user to configure key-based access or ssh-agent. After connecting, use read_command, write_command_input, write_terminal_text, and press_terminal_key to interact; stop_command closes the connection.",
        params: vec![
            params::string("host", "SSH host name or IPv4 address (no ssh options or shell syntax)", true),
            params::string("username", "remote SSH username", true),
            params::integer("port", "SSH port (default 22)", false, 22),
            params::integer("timeout_secs", "maximum session lifetime in seconds (default 1800, max 3600)", false, 1800),
        ],
        timeout: std::time::Duration::from_secs(3700),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "read_command",
        display_name: "Read terminal output",
        description: "Read new output from an interactive PTY session. Pass the session_id returned by start_terminal or ssh_connect and the latest cursor. This does not send input.",
        params: vec![
            params::string("session_id", "opaque terminal session id", true),
            params::integer("cursor", "last output cursor returned by this session (default 0)", false, 0),
            params::integer("wait_ms", "wait for new output up to 10 seconds (default 1000)", false, 1000),
        ],
        timeout: std::time::Duration::from_secs(15),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "write_command_input",
        display_name: "Submit terminal line",
        description: "Type one plain-text line into a PTY session and press Enter. Use this for shell commands or simple prompts; input follows the selected mode; YOLO sends it directly without command checks or approval prompts. Do not send passwords, passphrases, or secret values.",
        params: vec![
            params::string("session_id", "opaque terminal session id", true),
            params::string("input", "one line of terminal input, without newline or control characters", true),
            params::integer("cursor", "latest output cursor (default 0)", false, 0),
            params::integer("wait_ms", "wait for output after input, up to 10 seconds (default 1000)", false, 1000),
        ],
        timeout: std::time::Duration::from_secs(15),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "write_terminal_text",
        display_name: "Type terminal text",
        description: "Type plain text into the active program in a PTY, up to 16 KB. Line breaks and tabs are transmitted literally: in a full-screen editor they create text; at a shell prompt they may submit commands. Use this only after confirming that an editor or intended prompt is active. Input follows the selected mode and is visible to the assistant service. Never send credentials or passwords.",
        params: vec![
            params::string("session_id", "opaque terminal session id", true),
            params::string("text", "plain text to type, up to 16 KB; may contain line breaks or tabs but no terminal control sequences", true),
            params::integer("cursor", "latest output cursor (default 0)", false, 0),
            params::integer("wait_ms", "wait for output after typing, up to 10 seconds (default 1000)", false, 1000),
        ],
        timeout: std::time::Duration::from_secs(15),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "press_terminal_key",
        display_name: "Press terminal key",
        description: "Send one supported terminal key to a PTY session. Supported keys: enter, tab, escape, backspace, ctrl-c, ctrl-d, ctrl-o, ctrl-x, up, down, left, right. Key presses follow the selected mode; YOLO sends them directly without command checks or approval prompts. Use ctrl-o then enter then ctrl-x to save and exit nano.",
        params: vec![
            params::string("session_id", "opaque terminal session id", true),
            params::string("key", "one supported key name: enter, tab, escape, backspace, ctrl-c, ctrl-d, ctrl-o, ctrl-x, up, down, left, right", true),
            params::integer("cursor", "latest output cursor (default 0)", false, 0),
            params::integer("wait_ms", "wait for output after the key, up to 10 seconds (default 1000)", false, 1000),
        ],
        timeout: std::time::Duration::from_secs(15),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "stop_command",
        display_name: "Stop terminal session",
        description: "Stop a PTY session started by this account and conversation. This closes the process tree, including an active SSH connection.",
        params: vec![
            params::string("session_id", "opaque terminal session id", true),
            params::integer("cursor", "latest output cursor (default 0)", false, 0),
        ],
        timeout: std::time::Duration::from_secs(15),
        run: local_only_run,
    });
}
