//! Main-agent delegation. Workers follow an explicit assignment and return evidence.
//! Legacy role labels are accepted internally for existing conversations.

use serde_json::Value;

use super::params;
use crate::subagent::Role;
use crate::tools::errors::ToolError;
use crate::tools::registry::{ToolContext, ToolExecution, ToolRegistry};

pub fn register(reg: &mut ToolRegistry) {
    reg.register(ToolExecution {
        id: "delegate_to_agent",
        display_name: "Assign agent task",
        description:
            "Assign one bounded, independent subtask to a worker when parallel work will materially help, or when the user explicitly asks for agents. Give its objective, relevant context, file ownership, constraints, and checkable acceptance criteria; workers do not see the full conversation. Avoid overlapping edits. Inspect returned evidence and integrate or verify the result yourself. Continue independent work while workers run. If delegation fails, retry only after narrowing a safe assignment; otherwise do the work yourself. Never report unverified worker claims as fact.",
        params: vec![
            params::string("task", "the assignment: objective, scope or owned files, constraints, acceptance criteria, and evidence to return", true),
            params::string("context", "relevant project facts, prior findings and decisions; the worker does not see the full conversation", false),
        ],
        timeout: std::time::Duration::from_secs(crate::subagent::OUTER_TOOL_TIMEOUT_SECS),
        run: |ctx: &ToolContext, args: Value| {
            let subagents = ctx.subagents.clone();
            let task = args["task"].as_str().unwrap_or("").to_string();
            let context = args["context"].as_str().map(str::to_string);
            Box::pin(async move {
                let Some(subagents) = subagents else {
                    return Err(ToolError::unavailable("Agents are not available on this path."));
                };
                if task.trim().is_empty() {
                    return Err(ToolError::validation("delegate_to_agent requires a non-empty task"));
                }
                struct Noop;
                impl crate::subagent::SubagentSink for Noop {
                    fn emit(&self, _s: &crate::subagent::SubagentStatus) {}
                }
                let result = subagents
                    .run_delegate(ctx, &uuid::Uuid::new_v4().to_string(), Role::Coder, &task, context.as_deref(), &Noop)
                    .await;
                // Preserve the structured failure so the coordinator can decide what to do.
                Ok(result)
            })
        },
    });
}
