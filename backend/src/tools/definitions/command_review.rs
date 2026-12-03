//! `review_command_safety` — a fast, dedicated subagent that judges whether a
//! proposed shell command may run unattended in Auto mode.
//!
//! This is the "command safety reviewer" the user asked for in Auto mode: rather
//! than a rigid allowlist alone or asking the user for every command, the main
//! agent (before running a shell command) calls this tool, which spins a
//! CommandReviewer subagent with NO tools. The subagent reads only the command
//! text and returns a single-line verdict: ALLOW | ASK | BLOCK.
//!
//! The main agent then acts on that verdict. Belt-and-braces is kept: the desktop
//! Rust safety gate (`workspace/src-tauri/src/safety.rs`) still hard-blocks
//! destructive commands regardless of this verdict, and ASK surfaces the approval
//! prompt. So the subagent can reduce friction in Auto mode but never bypass the
//! last-line guard.

use serde_json::{json, Value};

use super::params;
use crate::subagent::Role;
use crate::tools::errors::ToolError;
use crate::tools::registry::{ToolContext, ToolExecution, ToolRegistry};

/// Ask the reviewer subagent for a verdict and coerce a stable ALLOW|ASK|BLOCK.
/// Returns None on any provider/network hiccup so callers can fall back safely.
pub async fn review_command(ctx: &ToolContext, command: &str) -> Option<CommandSafetyVerdict> {
    let subagents = ctx.subagents.clone()?;
    let task = format!(
        "Review this shell command for unattended safety. Return EXACTLY one line:\n\
         ALLOW|ASK|BLOCK — <short reason>\n\nCommand:\n```\n{command}\n```"
    );

    struct Noop;
    impl crate::subagent::SubagentSink for Noop {
        fn emit(&self, _s: &crate::subagent::SubagentStatus) {}
    }
    let sink = Noop;

    let result = subagents
        .run_delegate(ctx, "cmd-review", Role::CommandReviewer, &task, None, &sink)
        .await;

    let output = result.get("output").and_then(Value::as_str)?;
    let up = output.trim().to_ascii_uppercase();
    if up.starts_with("BLOCK") {
        Some(CommandSafetyVerdict::Block)
    } else if up.starts_with("ASK") {
        Some(CommandSafetyVerdict::Ask)
    } else if up.starts_with("ALLOW") {
        Some(CommandSafetyVerdict::Allow)
    } else {
        // The reviewer produced something unexpected — be conservative.
        Some(CommandSafetyVerdict::Ask)
    }
}

/// A structured command-safety verdict.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommandSafetyVerdict {
    Allow,
    Ask,
    Block,
}

pub fn register(reg: &mut ToolRegistry) {
    reg.register(ToolExecution {
        id: "review_command_safety",
        display_name: "Review command safety",
        description:
            "Before running a shell command in Auto mode, call this to get a fast verdict from a \
             dedicated command-safety reviewer subagent (no tools, reads only the command). Result: \
             a verdict of allow | ask | block. Act accordingly: allow → run it; ask → surface a \
             user approval prompt and only proceed if approved; block → do NOT run it and tell the \
             user why. This keeps Auto mode working unattended on safe commands without running \
             unknown or risky ones. Use it once per distinct command, not in a loop.",
        params: vec![
            params::string("command", "the exact shell command to review, exactly as it would be run", true),
        ],
        // Small, fast; the inner subagent budget is shorter. Generous outer margin.
        timeout: std::time::Duration::from_secs(60),
        run: |ctx: &ToolContext, args: Value| {
            let command = args.get("command").and_then(Value::as_str).unwrap_or("").trim().to_string();
            Box::pin(async move {
                if command.is_empty() {
                    return Err(ToolError::validation("missing 'command'"));
                }
                match review_command(ctx, &command).await {
                    Some(CommandSafetyVerdict::Allow) => Ok(json!({ "ok": true, "verdict": "allow" })),
                    Some(CommandSafetyVerdict::Ask) => Ok(json!({ "ok": true, "verdict": "ask" })),
                    Some(CommandSafetyVerdict::Block) => Ok(json!({ "ok": true, "verdict": "block" })),
                    None => Err(ToolError::unavailable(
                        "command-safety reviewer is not available right now; show the user the command for approval.",
                    )),
                }
            })
        },
    });
}
