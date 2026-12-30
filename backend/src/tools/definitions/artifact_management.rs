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
            "Save a COMPLETE persistent text file in ONE call. Supply the entire finished content in one file. Mark missing business facts visibly in the finished layout instead of inventing them. Check artifact_check after saving and correct any reported defects. Use this for substantial deliverables (code, HTML, config, notes, spec, script, report, CSV, SQL, etc.). `kind` may be html, markdown, text, or any text extension (json, css, csv, py, ts, yaml, ...). Never emit binary formats (pdf/docx/xlsx/zip/images) as text. Reusing a name REPLACES the entire file; it never appends. A short preview in the result does not mean the saved file is incomplete. Use list_artifact_sections / view_artifact_section / read_artifact / edit_artifact for subsequent inspection or real revisions.",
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
            params::integer("limit", "Optional read window in characters. 0 or omitted returns the complete file", false, 0),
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
            "Read a named section (from list_artifact_sections) or a line range. To read the next page, repeat the same selection with `from_char` set to the returned `next_offset`.",
        params: vec![
            params::string("name", "the artifact's filename", true),
            params::string("section", "an exact section title from list_artifact_sections; when given, `start_line`/`end_line` are ignored", false),
            params::integer("start_line", "1-based first line to view (inclusive); use with end_line, or give `section` instead", false, 1),
            params::integer("end_line", "1-based last line to view (inclusive); omit to view one line", false, 0),
            params::integer("from_char", "absolute character cursor from next_offset for the same selection", false, 0),
            params::integer("limit", "Optional read window in characters. 0 or omitted returns the complete selection", false, 0),
        ],
        timeout: std::time::Duration::from_secs(30),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "edit_artifact_section",
        display_name: "Edit artifact section",
        description:
            "Edit one uniquely named section from list_artifact_sections. Copy `search` exactly from view_artifact_section. It must match once. If no exact match exists, a unique match differing only in whitespace is accepted. The replacement is inserted verbatim and all text outside the match stays unchanged. Pass an empty string to delete the match.",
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

#[cfg(test)]
mod tests {
    use crate::chat::stream::validate_local_tool_args;
    use serde_json::json;

    #[test]
    fn artifact_bridge_preserves_source_and_accepts_section_cursors() {
        let tools = crate::tools::definitions::build_registry();
        let source = format!(
            "\r\n{}\treturn '🧭'  \r\n\r\n",
            "  value += 1\n".repeat(5000)
        );
        let create = json!({"name":"code.py", "kind":"py", "content":source});
        let edit = json!({"name":"code.py", "section":"run", "search":"old", "replace":source});
        for (name, args) in [("create_artifact", create), ("edit_artifact_section", edit)] {
            let validated = validate_local_tool_args(&tools, name, &args.to_string()).unwrap();
            assert_eq!(validated, args);
        }
        let page = json!({"name":"code.py", "section":"run", "from_char":30010});
        let validated =
            validate_local_tool_args(&tools, "view_artifact_section", &page.to_string()).unwrap();
        assert_eq!(validated["from_char"], 30010);
    }
}
