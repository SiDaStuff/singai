//! Ask-the-user tool — a native Sing AI interaction (no external API).
//!
//! Returns a structured "question + choices" payload. The chat layer surfaces it
//! as a UI prompt and pauses the assistant turn; when the user submits, their
//! answer is fed back. The tool NEVER invents an answer for the user.

use serde_json::{json, Value};

use super::params;
use crate::tools::errors::ToolError;
use crate::tools::registry::{ToolContext, ToolExecution, ToolRegistry};

pub fn register(reg: &mut ToolRegistry) {
    let p = vec![
        params::string("question", "the question to ask the user", true),
        params::strings("options", "optional multiple-choice answers", false),
        params::boolean("allow_free_text", "allow a free-text answer", true),
    ];
    reg.register(ToolExecution {
        id: "ask_user",
        display_name: "Ask the user",
        description:
            "Ask the user only when a missing decision or fact blocks safe, correct work. First resolve details already available in the conversation or project. Ask one focused question with concise, non-overlapping options when useful. Set allow_free_text when the user may need another answer. If the result has skipped=true, continue without repeating the question. Use a reasonable default for optional details and leave anything requiring explicit approval undone. Never invent an answer or treat a skip as consent.",
        params: p,
        timeout: std::time::Duration::from_secs(300),
        run: |_ctx: &ToolContext, args: Value| {
            Box::pin(async move {
                let question = args["question"].as_str().unwrap_or_default();
                if question.is_empty() {
                    return Err(ToolError::validation("question is required"));
                }
                let options = args["options"]
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .filter_map(|v| v.as_str().map(String::from))
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();
                let allow_free_text = args["allow_free_text"].as_bool().unwrap_or(true);
                Ok(json!({
                    "kind": "ask_user",
                    "question": question,
                    "options": options,
                    "allow_free_text": allow_free_text,
                    // The user's answer is awaited separately; it is never fabricated here.
                    "answer": Value::Null,
                }))
            })
        },
    });
}
