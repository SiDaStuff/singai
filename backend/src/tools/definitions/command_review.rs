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

/// Ask the reviewer subagent for a verdict and keep its reason for the caller.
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
    Some(parse_review_output(output))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommandSafetyDecision {
    Allow,
    Ask,
    Block,
}

/// The review decision and the reason that must be shown to the caller.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandSafetyVerdict {
    pub decision: CommandSafetyDecision,
    pub reason: String,
}

fn parse_review_output(output: &str) -> CommandSafetyVerdict {
    let line = output.lines().next().unwrap_or("").trim();
    let token = line
        .split_whitespace()
        .next()
        .unwrap_or("")
        .trim_end_matches(|c: char| !c.is_ascii_alphabetic())
        .to_ascii_uppercase();
    let decision = match token.as_str() {
        "ALLOW" => CommandSafetyDecision::Allow,
        "ASK" => CommandSafetyDecision::Ask,
        "BLOCK" => CommandSafetyDecision::Block,
        _ => {
            return CommandSafetyVerdict {
                decision: CommandSafetyDecision::Ask,
                reason: "The reviewer did not return a clear verdict. Review the command before continuing.".to_string(),
            };
        }
    };
    let tail = line.get(token.len()..).unwrap_or_default();
    let reason = tail
        .trim_start_matches(|c: char| c.is_whitespace() || matches!(c, '—' | '–' | '-' | '|' | ':'))
        .chars()
        .filter(|c| !c.is_control())
        .take(320)
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let reason = if reason.is_empty() {
        match decision {
            CommandSafetyDecision::Allow => "The reviewer allowed this command but did not provide a reason.",
            CommandSafetyDecision::Ask => "The reviewer requests approval but did not provide a reason.",
            CommandSafetyDecision::Block => "The reviewer blocked this command but did not provide a reason. Inspect it and try a narrower, read-only alternative.",
        }
        .to_string()
    } else {
        reason
    };
    CommandSafetyVerdict { decision, reason }
}

pub fn register(reg: &mut ToolRegistry) {
    reg.register(ToolExecution {
        id: "review_command_safety",
        display_name: "Review command safety",
        description:
            "Before running a shell command in Auto mode, call this to get a fast verdict from a \
             dedicated command-safety reviewer subagent (no tools, reads only the command). Result: \
             a verdict of allow | ask | block plus a reason. Act accordingly: allow → run it; ask → \
             surface a user approval prompt and only proceed if approved; block → do NOT run it and \
             pass its reason to the user. If no reason is returned, say so and offer a narrower, \
             read-only alternative. This keeps Auto mode working unattended on safe commands without running \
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
                    Some(verdict) => {
                        let label = match verdict.decision {
                            CommandSafetyDecision::Allow => "allow",
                            CommandSafetyDecision::Ask => "ask",
                            CommandSafetyDecision::Block => "block",
                        };
                        Ok(json!({ "ok": true, "verdict": label, "reason": verdict.reason }))
                    }
                    None => Err(ToolError::unavailable(
                        "command-safety reviewer is not available right now; show the user the command for approval.",
                    )),
                }
            })
        },
    });
}

#[cfg(test)]
mod tests {
    use super::{parse_review_output, CommandSafetyDecision};

    #[test]
    fn parsed_block_keeps_the_reviewer_reason() {
        let verdict = parse_review_output("BLOCK — this command deletes project files");
        assert_eq!(verdict.decision, CommandSafetyDecision::Block);
        assert_eq!(verdict.reason, "this command deletes project files");
    }

    #[test]
    fn block_without_reason_gets_a_clear_fallback() {
        let verdict = parse_review_output("BLOCK");
        assert_eq!(verdict.decision, CommandSafetyDecision::Block);
        assert!(verdict.reason.contains("did not provide a reason"));
        assert!(verdict.reason.contains("read-only alternative"));
    }

    #[test]
    fn unclear_output_requires_review_instead_of_being_allowed() {
        let verdict = parse_review_output("I am not sure");
        assert_eq!(verdict.decision, CommandSafetyDecision::Ask);
        assert!(verdict.reason.contains("clear verdict"));
    }
}
