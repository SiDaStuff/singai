//! `view_attachment` — pull a specific attached file's content into context on
//! demand, by its stable id.
//!
//! Attachments live in RAM for the current turn only (`ctx.turn_attachments`).
//! The turn already tells the model which files are attached (with ids); this
//! tool lets the model re-read one in full — e.g. after the inline copy was
//! truncated, or to act on an image/file it wants to reference in another tool.

use serde_json::{json, Value};

use super::params;
use crate::tools::errors::ToolError;
use crate::tools::registry::{ToolContext, ToolExecution, ToolRegistry};

pub fn register(reg: &mut ToolRegistry) {
    reg.register(ToolExecution {
        id: "view_attachment",
        display_name: "View attachment",
        description:
            "Return the content of a file attached to the current message, by its id (the ids are \
             listed in the message). Use this to read a text file in full (e.g. when its inline copy \
             was truncated) or to confirm which file you are about to edit. For images, pass the id \
             to image_edit/image_variation to edit that specific image.",
        params: vec![params::string(
            "id",
            "the attachment id shown in the message's file list",
            true,
        )],
        timeout: std::time::Duration::from_secs(15),
        run: |ctx: &ToolContext, args: Value| {
            let attachments = ctx.turn_attachments.clone();
            let id = args.get("id").and_then(Value::as_str).unwrap_or("").trim().to_string();
            Box::pin(async move {
                if id.is_empty() {
                    return Err(ToolError::validation("missing 'id'"));
                }
                let Some(a) = attachments.iter().find(|a| a.id == id) else {
                    let available: Vec<String> =
                        attachments.iter().map(|a| format!("{} ({})", a.id, a.name)).collect();
                    return Err(ToolError::validation(format!(
                        "no attachment with id '{id}'. Available: {}",
                        if available.is_empty() {
                            "none".to_string()
                        } else {
                            available.join(", ")
                        }
                    )));
                };
                if a.mime.starts_with("image/") {
                    // Images are already visible to a vision model; describe it and
                    // return a data URL so a caller can pass it onward if needed.
                    let b64 = {
                        use base64::Engine as _;
                        base64::engine::general_purpose::STANDARD.encode(&a.bytes)
                    };
                    return Ok(json!({
                        "ok": true,
                        "id": a.id,
                        "name": a.name,
                        "mime": a.mime,
                        "kind": "image",
                        "note": "This is an image. To edit it, call image_edit with this id.",
                        "data_url": format!("data:{};base64,{}", a.mime, b64),
                    }));
                }
                // Text-ish: return as UTF-8 (lossy) up to a bounded size.
                let text = String::from_utf8_lossy(&a.bytes);
                const MAX: usize = 60_000;
                let (body, truncated) = if text.chars().count() > MAX {
                    (text.chars().take(MAX).collect::<String>(), true)
                } else {
                    (text.to_string(), false)
                };
                Ok(json!({
                    "ok": true,
                    "id": a.id,
                    "name": a.name,
                    "mime": a.mime,
                    "kind": "text",
                    "truncated": truncated,
                    "content": body,
                }))
            })
        },
    });
}
