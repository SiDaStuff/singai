//! Persistent artifact tools (collaborative file workspace).
//!
//! An "artifact" is any persistent text file the agent builds — code, HTML,
//! Markdown, JSON, CSS, config, a report — stored in the browser's IndexedDB
//! (account + conversation-scoped) and never persisted server-side. Artifacts
//! are the renamed + expanded successor to the old `document` tools: alongside
//! whole-file create/read/edit, the agent can now LIST sections, VIEW a targeted
//! section or a line-range of a file, and make a PROXIMITY-aware edit to one
//! section — so it can build and refine a large file part-by-part without
//! regenerating it or dumping the whole thing into context.
//!
//! On the STATELESS/local-first path these tools are intercepted by
//! `LOCAL_DATA_TOOLS` in the chat stream and executed client-side through the
//! local-data tool bridge. Registration here exists so the registry offers each
//! tool's schema to the model via `permitted_schemas` and has a safe
//! `unavailable` fallback if a call ever reaches this closure.

use crate::tools::definitions::task_management::local_only_run;
use crate::tools::registry::{ToolExecution, ToolRegistry};

use super::params;

/// Register the artifact tools with schemas the model can call.
pub fn register(reg: &mut ToolRegistry) {
    reg.register(ToolExecution {
        id: "create_artifact",
        display_name: "Create artifact",
        description:
            "Save a COMPLETE persistent text file in ONE call (up to 512K characters). Supply the entire finished content in one file. Mark missing business facts visibly in the finished layout instead of inventing them. Check artifact_check after saving and correct any reported defects. Use this for substantial deliverables (code, HTML, config, notes, spec, script, report, CSV, SQL, etc.). `kind` may be html, markdown, text, or any text extension (json, css, csv, py, ts, yaml, ...). Never emit binary formats (pdf/docx/xlsx/zip/images) as text. Reusing a name REPLACES the entire file; it never appends. A short preview in the result does not mean the saved file is incomplete. Use list_artifact_sections / view_artifact_section / read_artifact / edit_artifact for subsequent inspection or real revisions.",
        params: vec![
            params::string("name", "filename WITH extension (e.g. index.html, data.json, styles.css, report.md)", true),
            params::string("kind", "artifact type: html | markdown | text, or any text extension (json, css, csv, py, ts, yaml, ...)", true),
            params::string("content", "the full initial content of the artifact (UTF-8 text)", true),
        ],
        timeout: std::time::Duration::from_secs(30),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "read_artifact",
        display_name: "Read artifact",
        description:
            "Read a saved artifact for inspection or a targeted revision. Returns content plus `total_chars`/`truncated`; `truncated` describes THIS READ window only, not the saved file or a tool failure. If true, read again with `offset` = `next_offset`. Do not rewrite or split a complete artifact because a read is paged.",
        params: vec![
            params::string("name", "the artifact's filename", true),
            params::integer("offset", "character offset to start reading from (default 0)", false, 0),
            params::integer("limit", "max characters to return", false, 40000),
        ],
        timeout: std::time::Duration::from_secs(30),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "edit_artifact",
        display_name: "Edit artifact",
        description:
            "Make a TARGETED edit to an artifact by replacing one exact piece of text with another (it does not regenerate the artifact). `search` must occur exactly once — copy it verbatim from read_artifact or view_artifact_section. `replace` is required: pass the new text, or an explicit empty string \"\" to delete the matched text. Returns the new size so you can verify.",
        params: vec![
            params::string("name", "the artifact's filename", true),
            params::string("search", "the exact text to find and replace (must occur exactly once)", true),
            params::string("replace", "the replacement text; pass \"\" to delete the matched text", true),
        ],
        timeout: std::time::Duration::from_secs(30),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "list_artifact_sections",
        display_name: "List artifact sections",
        description:
            "Index the named sections of a saved artifact — headings (#, ##, etc. in Markdown; <h1>/<h2>/<h3> titles in HTML) plus the file's line count and size. Returns a compact table of section titles with their start line/character offsets, so you can locate where to build, read, or edit WITHOUT loading the whole file. Ideal before view_artifact_section on a large artifact.",
        params: vec![
            params::string("name", "the artifact's filename", true),
        ],
        timeout: std::time::Duration::from_secs(30),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "view_artifact_section",
        display_name: "View artifact section",
        description:
            "Read ONE targeted part of a saved artifact without loading the whole file: either a named section (from list_artifact_sections) or a line range. Use this to inspect or revise a specific part of a large artifact. Returns the section text with `offset`/`next_offset` so you can page a long section. Prefer this over reading the entire artifact.",
        params: vec![
            params::string("name", "the artifact's filename", true),
            params::string("section", "an exact section title from list_artifact_sections; when given, `start_line`/`end_line` are ignored", false),
            params::integer("start_line", "1-based first line to view (inclusive); use with end_line, or give `section` instead", false, 1),
            params::integer("end_line", "1-based last line to view (inclusive); omit to view one line", false, 0),
            params::integer("limit", "max characters to return in one call (paged)", false, 30000),
        ],
        timeout: std::time::Duration::from_secs(30),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "edit_artifact_section",
        display_name: "Edit artifact section",
        description:
            "Make a TARGETED, proximity-aware edit to ONE named section of a saved artifact (from list_artifact_sections). Replaces the first exact `search` in the COLLAPSED (whitespace/line-break-normalized) text of that section with `replace`. Use this to refine a specific part of a large artifact without touching the rest. `search` must match exactly once within the section. Pass `replace` as an explicit empty string \"\" to delete the matched text.",
        params: vec![
            params::string("name", "the artifact's filename", true),
            params::string("section", "the exact section title from list_artifact_sections to edit inside", true),
            params::string("search", "the exact text to find and replace within the section (must occur exactly once)", true),
            params::string("replace", "the replacement text; pass \"\" to delete the matched text", true),
        ],
        timeout: std::time::Duration::from_secs(30),
        run: local_only_run,
    });
}
