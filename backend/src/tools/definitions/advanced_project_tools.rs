//! Advanced read-only desktop project tools (Workspace / Tauri).
//!
//! These tools complement the five basic project tools and execute client-side
//! inside the Tauri desktop shell, strictly scoped to the opened folder. They
//! remove friction for the model on large projects:
//!   * `read_project_file_page`  — read a specific LINE RANGE of one file (the
//!     whole-file read caps at 1,000 lines; this gets the rest without dumping
//!     a huge blob). Returns only the requested window with line numbers.
//!   * `read_multiple_files`     — read several small files in ONE call, so the
//!     model does not burn a tool call per file when it just needs the gist.
//!   * `project_find`            — scoped, bounded symbol/reference search:
//!     restrict to a directory, match by glob (e.g. `*.rs`), and cap the number
//!     of hits so a noisy term never floods the context.
//!
//! They are intercepted by `LOCAL_DATA_TOOLS` in `chat/stream.rs` and offered
//! only on stateless turns that carry an active desktop workspace context,
//! exactly like the rest of the project tool family.

use crate::tools::definitions::task_management::local_only_run;
use crate::tools::registry::{ToolExecution, ToolRegistry};

use super::params;

/// Tool IDs for the advanced read-only desktop project tools.
pub const DESKTOP_ADVANCED_PROJECT_TOOLS: &[&str] = &[
    "read_project_file_page",
    "read_multiple_files",
    "project_find",
];

/// Register the advanced desktop project tools with schemas the model can call.
pub fn register(reg: &mut ToolRegistry) {
    reg.register(ToolExecution {
        id: "read_project_file_page",
        display_name: "Read project file page",
        description:
            "Read a specific line window of a text file inside the opened desktop project. Use this to see the REST of a file when read_project_file returned `truncated: true` (it caps at 1,000 lines), or to jump straight to a region search_project_files pointed you at (that tool returns `line` numbers). Pass `path` (relative, verbatim from a tool result), `start_line` (1-based, default 1) and `end_line` (inclusive, default start+200). The result includes 1-based line numbers, total_lines, file size, and page/source limits. Pages contain at most 500 lines and 40 KB of text; source files up to 16 MB can be paged. When truncated, request the remaining lines starting after end_line. If line_truncated is true, the final line itself exceeds the page limit and cannot be recovered completely with line pagination. .env and secret files are refused.",
        params: vec![
            params::string("path", "relative file path inside the project (e.g. src/main.rs)", true),
            params::integer("start_line", "1-based first line to read (default 1)", false, 1),
            // Let the project reader compute the default from the requested start.
            crate::tools::schemas::Param {
                default: None,
                ..params::integer("end_line", "Inclusive JSON integer, e.g. 640. Omit for start_line + 200 (max start_line + 499).", false, 201)
            },
        ],
        timeout: std::time::Duration::from_secs(15),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "read_multiple_files",
        display_name: "Read multiple files",
        description:
            "Read up to 5 small text files at once (`paths` is an array of relative paths, each read with the same 40 KB / 1,000-line cap as read_project_file and each kept under 500 lines when it is larger). Use this INSTEAD of five separate read_project_file calls when you only need the gist of several related files (a component + its styles + its test). The result is an array of entries `{file, language, total_lines, truncated, lines}` in the order you asked. Individual failures are reported per-file (the call itself still succeeds) so one missing path does not waste the rest. .env and secret files are refused.",
        params: vec![
            params::strings(
                "paths",
                "array of 1-5 relative file paths inside the project, e.g. [\"src/a.ts\", \"src/b.ts\"]",
                true,
            ),
        ],
        timeout: std::time::Duration::from_secs(30),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "project_find",
        display_name: "Find in project",
        description:
            "Scoped, bounded search over the opened desktop project. Search for a short case-insensitive substring (`query`, like search_project_files) but with three extras: (1) `in_dir` restricts the scan to one relative subdirectory (e.g. \"backend/src\") to avoid noisy matches elsewhere; (2) `glob` filters to files matching a simple pattern such as \"*.rs\", \"*.ts\", or \"vite.config.*\" (single `*` matches within one path segment; omit for all text files); (3) `max_results` caps the returned matches (default 40, max 200). Returns `matches` with `file` (relative path), `line` (1-based), `text` (trimmed line) and `files_matched`. Use it to find symbols, functions, imports and references without reading whole files, and to zero in on one part of a large project.",
        params: vec![
            params::string("query", "case-insensitive substring to search for", true),
            params::string("in_dir", "restrict the search to this relative directory (e.g. \"backend/src\"; omit for the whole project)", false),
            params::string("glob", "only search files whose path matches this simple glob (e.g. \"*.rs\", \"*.ts\")", false),
            params::integer("max_results", "maximum matches to return (default 40, max 200)", false, 40),
        ],
        timeout: std::time::Duration::from_secs(30),
        run: local_only_run,
    });
}
