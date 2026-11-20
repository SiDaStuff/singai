//! `delegate_to_agent` — hand a bounded, isolated piece of work to a
//! specialized subagent (Phase 4C). The main agent stays the coordinator: it
//! splits a complex request into subtasks and delegates each to a suitable role
//! (Researcher, Coder, Analyst, Reviewer). The subagent runs as a nested,
//! bounded inference with its own system prompt, restricted tool set, and a
//! small turn budget; its final answer is returned as this tool's result so the
//! main agent can incorporate it. Never delegates recursively (a subagent's tool
//! list excludes this tool), so depth is capped at 1.

use serde_json::Value;

use super::params;
use crate::subagent::Role;
use crate::tools::errors::ToolError;
use crate::tools::registry::{ToolContext, ToolExecution, ToolRegistry};

pub fn register(reg: &mut ToolRegistry) {
    reg.register(ToolExecution {
        id: "delegate_to_agent",
        display_name: "Delegate to subagent",
        description:
            "Delegate one bounded subtask to a specialized subagent and get its concise result \
             back. Roles: researcher (gathers facts/sources), coder (writes/reasons about code), \
             analyst (computes/analyzes numbers), reviewer (critically checks work). Use this to \
             parallelize independent subtasks of a larger request. Keep each task SMALL and \
             self-contained so the subagent can finish it; do not delegate trivial steps you can \
             do inline. If a subagent comes back empty/failed, retry once with a smaller, sharper \
             task, or take the work over inline — do not fabricate its findings. Only return what \
             the subagent actually produced — never invent its output.",
        params: vec![
            params::string("role", "the specialist role: researcher | coder | analyst | reviewer", true),
            params::string("task", "the exact, self-contained task for that subagent", true),
            params::string("context", "optional extra context to pass; the subagent never sees the whole conversation", false),
        ],
        // Outer safety margin only; the subagent enforces a shorter shared
        // execution budget internally (see EXECUTION_BUDGET_SECS).
        timeout: std::time::Duration::from_secs(crate::subagent::OUTER_TOOL_TIMEOUT_SECS),
        run: |ctx: &ToolContext, args: Value| {
            let subagents = ctx.subagents.clone();
            let role_str = args["role"].as_str().unwrap_or("").to_string();
            let task = args["task"].as_str().unwrap_or("").to_string();
            let context = args["context"].as_str().map(str::to_string);
            Box::pin(async move {
                let Some(subagents) = subagents else {
                    return Err(ToolError::unavailable(
                        "Subagents are not available on this path.",
                    ));
                };
                let Some(role) = Role::from_label(&role_str) else {
                    return Err(ToolError::validation(format!(
                        "unknown role '{role_str}' (expected researcher | coder | analyst | reviewer)"
                    )));
                };
                // Live status is streamed by the main tool loop via the concurrent
                // batch; this fallback path (a direct call) uses a no-op sink.
                struct Noop;
                impl crate::subagent::SubagentSink for Noop {
                    fn emit(&self, _s: &crate::subagent::SubagentStatus) {}
                }
                let sink = Noop;
                let result = subagents
                    .run_delegate(ctx, "direct", role, &task, context.as_deref(), &sink)
                    .await;
                if result["ok"].as_bool().unwrap_or(false) {
                    Ok(result)
                } else {
                    let msg = result["message"].as_str().unwrap_or("delegate failed").to_string();
                    Err(ToolError::failure(msg))
                }
            })
        },
    });
}
