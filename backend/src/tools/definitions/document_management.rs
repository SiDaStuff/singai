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
            "Save a COMPLETE persistent text file in ONE call. Supply the entire finished content in one file. Mark missing business facts visibly in the finished layout instead of inventing them. Check artifact_check after saving and correct any reported defects. Use this for substantial deliverables (code, HTML, config, notes, spec, script, report, CSV, SQL, etc.). `kind` may be html, markdown, text, or any text extension (json, css, csv, py, ts, yaml, ...). Never emit binary formats (pdf/docx/xlsx/zip/images) as text. Reusing a name REPLACES the entire file; it never appends. A short preview in the result does not mean the saved file is incomplete. Use read_document / edit_document for subsequent inspection or real revisions.",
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
            "Read a saved document for inspection or a targeted revision. Returns content plus `total_chars`/`truncated`; `truncated` describes this READ window only, not the saved file or a tool failure. If true, read again with `offset` = `next_offset`. Do not rewrite or split a complete document because a read is paged.",
        params: vec![
            params::string("name", "the document's filename", true),
            params::integer("offset", "character offset to start reading from (default 0)", false, 0),
            params::integer("limit", "Optional read window in characters. 0 or omitted returns the complete file", false, 0),
        ],
        timeout: std::time::Duration::from_secs(30),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "edit_document",
        display_name: "Edit document",
        description:
            "Make a TARGETED edit to a document by replacing one exact piece of text with another (it does not regenerate the document). `search` must occur exactly once — copy it verbatim from read_document. `replace` is required: pass the new text, or an explicit empty string \"\" to delete the matched text. Returns the new size so you can verify.",
        params: vec![
            params::string("name", "the document's filename", true),
            params::string("search", "the exact text to find and replace (must occur exactly once)", true),
            params::string("replace", "the replacement text; pass \"\" to delete the matched text", true),
        ],
        timeout: std::time::Duration::from_secs(30),
        run: local_only_run,
    });
}
