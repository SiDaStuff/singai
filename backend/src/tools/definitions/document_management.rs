//! Persistent document tools (collaborative file workspace).
//!
//! Lets the main agent create a document/file (HTML, Markdown, plain text) that is
//! stored locally in the browser's IndexedDB, then READ and EDIT it in place by
//! specific parts — so the agent (and subagents via shared `read_document`) can all
//! work on the same file and refine it without regenerating the whole thing.
//!
//! On the STATELESS/local-first path these tools are intercepted by
//! `LOCAL_DATA_TOOLS` in the chat stream and executed client-side through the
//! local-data tool bridge (they never run the server-side closure here). The
//! document lives in the browser, account + conversation-scoped, and is NOT
//! persisted server-side. Registration here exists so the registry:
//!   1) offers each tool's schema to the model via `permitted_schemas`, and
//!   2) has a safe `unavailable` fallback if a call ever reaches this closure.
//!
//! Previewable kinds: html, markdown, text are shown in the chat; the frontend
//! renders an HTML document in a sandboxed preview popup.

use crate::tools::definitions::task_management::local_only_run;
use crate::tools::registry::{ToolExecution, ToolRegistry};

use super::params;

/// Register the persistent document tools with schemas the model can call.
pub fn register(reg: &mut ToolRegistry) {
    reg.register(ToolExecution {
        id: "create_document",
        display_name: "Create document",
        description:
            "Create a persistent document/file for the current work and store it in the workspace. PREFER THIS OVER PASTING LARGE CONTENT INTO THE CHAT: for any substantial deliverable (code, an HTML page, JSON/CSS config, notes, a spec, a script, a report, a CSV/TSV dataset, YAML/TOML, LaTeX, an SQL migration, etc.), put the full content in a document with create_document instead of embedding it as chat text — it stays editable and collaborative. The browser lets the user preview, edit-inline, download, and reuse it. kind may be html, markdown, text, or ANY text-based file extension (json, css, csv, tsv, yaml, toml, xml, svg, js, mjs, ts, tsx, py, rb, go, rs, java, c, cpp, h, php, sh, sql, graphql, vue, svelte, scss, less, rst, tex, org, log, diff, ...) — the browser shows/downloads the raw UTF-8 content as-is. Do NOT emit binary formats (pdf/docx/xlsx/zip/images) as raw text here — those are binary containers and would be unreadable; generate text formats that carry the needed information and name them accordingly. Returns a stable document id + name so you (or subagents) can read and edit it in place; it is NOT regenerated unless you call create_document again — use edit_document for targeted changes.",
        params: vec![
            params::string("name", "filename WITH extension (e.g. index.html, data.json, styles.css, report.md)", true),
            params::string("kind", "document type: html | markdown | text, or any text extension (json, css, csv, py, ts, yaml, ...)", true),
            params::string("content", "the full initial content of the document (UTF-8 text)", true),
        ],
        timeout: std::time::Duration::from_secs(30),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "read_document",
        display_name: "Read document",
        description:
            "Read the current content of a document you (or a subagent) created in this conversation, so you can collaborate on it and make targeted edits. Returns the name, kind, and full content.",
        params: vec![params::string("name", "the document's filename", true)],
        timeout: std::time::Duration::from_secs(30),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "edit_document",
        display_name: "Edit document",
        description:
            "Make a TARGETED edit to a document by replacing one exact piece of text with another. This changes only the matched part — it does NOT regenerate the document. To remove text, pass an empty replace. After editing, returns the new content length so you can verify. Fails clearly if the search text is not found (exactly once).",
        params: vec![
            params::string("name", "the document's filename", true),
            params::string("search", "the exact text to find and replace (must occur once)", true),
            params::string("replace", "the replacement text (empty removes it)", false),
        ],
        timeout: std::time::Duration::from_secs(30),
        run: local_only_run,
    });
}
