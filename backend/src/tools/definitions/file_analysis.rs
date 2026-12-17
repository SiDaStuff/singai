//! File analysis tool — secure, **in-memory** text extraction from an attachment.
//!
//! Uploaded bytes are never persisted. They arrive with the chat turn, are held
//! in RAM (`ToolContext::turn_attachments`), and are analyzed here then dropped.
//! The tool extracts human-readable text for text-based formats (TXT, CSV, JSON,
//! Markdown, source). Binary containers (PDF, DOCX, XLSX) are rejected with a
//! clear message until a safe, library-based parser is added. The tool never
//! executes uploaded bytes, never writes them to disk, and never fabricates file
//! content.

use serde_json::{json, Value};

use super::params;
use crate::tools::errors::ToolError;
use crate::tools::registry::{ToolContext, ToolExecution, ToolRegistry};

pub fn register(reg: &mut ToolRegistry) {
    let p = vec![params::string(
        "question",
        "optional specific question about the file",
        false,
    )];
    reg.register(ToolExecution {
        id: "file_analysis",
        display_name: "File analysis",
        description: "Extract and analyze text from current-turn text attachments such as TXT, CSV, JSON, Markdown, and source code. Use for direct analysis of supported text files; for PDFs and office documents use search_attachments when available, and for images use inspect_image when available. If a needed tool is unavailable, say so rather than infer the file contents. This tool does not execute file contents or write files.",
        params: p,
        timeout: std::time::Duration::from_secs(60),
        run: |ctx: &ToolContext, args: Value| {
            // Clone the in-memory attachment store; concurrency is bounded by the
            // per-turn budget (max 5 tool calls) and the engine's timeout.
            let attachments = ctx.turn_attachments.clone();
            let question = args["question"]
                .as_str()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_default();
            Box::pin(async move { run_analysis(attachments, question).await })
        },
    });
}

/// Analyze the most recent attachment for the current in-memory turn.
///
/// Bytes live only in `attachments` (RAM) for the duration of the request; a
/// standalone `/api/tools/execute` call has no attached file, so it reports
/// "no file attached". Ownership is implicit: the attachments were validated and
/// scoped to this user's turn by the chat layer.
async fn run_analysis(
    attachments: std::sync::Arc<Vec<crate::chat::stream::GenerateAttachment>>,
    question: String,
) -> Result<Value, ToolError> {
    let Some(att) = attachments.last() else {
        return Err(ToolError::unavailable(
            "No file is attached to analyze. Attach a TXT, CSV, JSON or Markdown file and try again.",
        ));
    };

    if att.bytes.len() > 15 * 1024 * 1024 {
        return Err(ToolError::validation(
            "This file is too large to analyze in memory (limit 15 MB).",
        ));
    }

    // Decode text only for text-based formats; never execute or parse binary.
    let text = decode_text(&att.mime, &att.name, att.bytes.as_ref())
        .ok_or_else(|| ToolError::validation(
            "This file type (PDF/DOCX/XLSX/binary) needs a safe parser that isn't available yet. Please upload a text-based file (TXT, CSV, JSON, Markdown, source code).",
        ))?;

    let question = (!question.is_empty()).then_some(&*question);
    summarize(&att.name, &att.mime, &text, question)
}

/// Return the decoded text for a text-based format; `None` for unsupported binary.
fn decode_text(mime: &str, name: &str, bytes: &[u8]) -> Option<String> {
    let is_text = match mime.to_ascii_lowercase().as_str() {
        "text/plain" | "text/csv" | "text/markdown" | "text/html" | "application/json"
        | "application/x-json" => true,
        _ => {
            let lower = name.to_ascii_lowercase();
            lower.ends_with(".txt")
                || lower.ends_with(".csv")
                || lower.ends_with(".md")
                || lower.ends_with(".json")
                || lower.ends_with(".jsonl")
        }
    };
    if !is_text {
        return None;
    }
    // Reject clearly-binary payloads (NUL bytes) even if the MIME claims text.
    if bytes.iter().take(4096).any(|&b| b == 0) {
        return None;
    }
    // In-memory copy for analysis; original buffer is dropped after the turn.
    String::from_utf8(bytes.to_vec()).ok()
}

fn summarize(
    name: &str,
    mime: &str,
    text: &str,
    question: Option<&str>,
) -> Result<Value, ToolError> {
    let chars = text.chars().count();
    let lines = text.lines().count();
    let mut excerpt = text.chars().take(1200).collect::<String>();
    if text.chars().count() > 1200 {
        excerpt.push('…');
    }

    // For CSV / structured, surface row/field counts.
    let mut csv_rows: Option<i64> = None;
    let mut json_keys: Option<Vec<String>> = None;
    let lower_name = name.to_ascii_lowercase();
    if lower_name.ends_with(".csv") {
        csv_rows = Some(text.lines().filter(|l| !l.trim().is_empty()).count() as i64);
    }
    if lower_name.ends_with(".json") {
        if let Ok(v) = serde_json::from_str::<Value>(text) {
            if let Some(obj) = v.as_object() {
                json_keys = Some(obj.keys().cloned().collect());
            }
        }
    }

    let mut out = json!({
        "kind": "file_analysis",
        "filename": name.trim(),
        "mime": mime,
        "chars": chars,
        "lines": lines,
        "excerpt": excerpt,
        "question": question.unwrap_or(""),
    });
    if let Some(rows) = csv_rows {
        out["rows"] = json!(rows);
    }
    if let Some(keys) = json_keys {
        out["json_keys"] = json!(keys.len());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_text_formats() {
        assert!(decode_text("text/plain", "a.txt", b"hello").is_some());
        assert!(decode_text("text/csv", "a.csv", b"x,y\n1,2\n").is_some());
        assert!(decode_text("application/json", "a.json", br#"{"a":1}"#).is_some());
        // Binary MIME / NUL bytes are rejected (never executed/parsed).
        assert!(decode_text("application/pdf", "a.pdf", b"%PDF-1.4").is_none());
        assert!(decode_text("text/plain", "a.txt", b"ok\0bad").is_none());
    }

    #[test]
    fn summarize_reports_counts_and_excerpt() {
        let v = summarize("data.csv", "text/csv", "a,b\n1,2\n3,4\n", None).unwrap();
        assert_eq!(v["rows"], 3); // header line + 2 data rows
        assert!(v["excerpt"].as_str().unwrap().contains("a,b"));
        let j = summarize(
            "x.json",
            "application/json",
            r#"{"name":"Sing","level":3}"#,
            None,
        )
        .unwrap();
        assert_eq!(j["json_keys"], 2);
    }

    #[tokio::test]
    async fn analyzes_in_memory_attachment_without_persistence() {
        use crate::chat::stream::GenerateAttachment;
        let csv = "name,amount\nSing AI,42\nCloudflare,7\n";
        let attachments = vec![GenerateAttachment {
            id: "test-1".into(),
            name: "budget.csv".into(),
            mime: "text/csv".into(),
            bytes: csv.as_bytes().to_vec(),
        }];
        let out = run_analysis(
            std::sync::Arc::new(attachments),
            "what is the total amount?".into(),
        )
        .await
        .unwrap();
        assert!(out["excerpt"].as_str().unwrap().contains("Sing AI"));
        assert!(out["excerpt"].as_str().unwrap().contains("42"));
        assert_eq!(out["rows"], 3);
        // No attachments in context → clean "no file" error (not a DB read).
        let none = run_analysis(std::sync::Arc::new(Vec::new()), String::new())
            .await
            .unwrap_err();
        assert!(none.message.to_lowercase().contains("no file"));
    }
}
