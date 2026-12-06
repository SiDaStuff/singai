#!/usr/bin/env python3
"""Move SubagentRunner construction in stream.rs to after `permitted` is built,
and pass `permitted` (the main agent's permission-gated tool list) into it."""
import io

path = r"backend\src\chat\stream.rs"
with io.open(path, "r", encoding="utf-8", newline="") as f:
    content = f.read()

# The file uses CRLF; normalize tokens to the file's actual line endings.
nl = "\r\n" if "\r\n" in content else "\n"

# 1. Remove the EARLY SubagentRunner construction block.
start_tok = "        // Phase 4C: give the `delegate_to_agent` tool a bounded, isolated"
end_tok = ("            failures: std::sync::Mutex::new(std::collections::HashMap::new())," +
           nl + "        }));")
si = content.find(start_tok)
ei = content.find(end_tok, si)
print("early block si/ei:", si, ei)
assert si >= 0 and ei > si, "early block not found"
early = content[si:ei + len(end_tok)]
# Replace with empty (leave a blank line).
content = content[:si] + content[ei + len(end_tok):]

# 2. Insert the NEW construction right after `active_tools.sort_unstable();`
anchor = "        active_tools.sort_unstable();"
ai = content.find(anchor)
print("anchor found at:", ai)
assert ai >= 0, "anchor not found"

new_block = '''        active_tools.sort_unstable();
        // Phase 4C: give the `delegate_to_agent` tool a bounded, isolated
        // subagent runner bound to this turn's provider/model/cancellation.
        // It carries the main agent's PERMISSION-GATED tool set (`permitted`),
        // so a subagent gets exactly the same tools as the main agent (Claude
        // Code style), minus the turn-level controls (`end_turn` / `ask_user` /
        // `delegate_to_agent`) that `tools_for` strips.
        tool_ctx.subagents = Some(Arc::new(crate::subagent::SubagentRunner {
            provider: provider.clone(),
            model: model.clone(),
            model_id,
            tools: tools.clone(),
            db: db.clone(),
            config: config.clone(),
            user_id,
            request_id: request_id.clone(),
            cancel_rx: cancel_rx.clone(),
            concurrency: Arc::new(tokio::sync::Semaphore::new(
                crate::subagent::MAX_CONCURRENT_SUBAGENTS,
            )),
            // Subagents share the turn's browser-side local-tool bridge so they
            // can use the same project/artifact/memory/task tools as the main
            // agent (their client_tool_request events are forwarded as SSE by
            // the delegate block below).
            local_tools: if is_stateless {
                Some(local_tools.clone())
            } else {
                None
            },
            turn_attachments: turn_attachments.clone(),
            has_desktop_project,
            local_tool_requests: std::sync::Mutex::new(None),
            failures: std::sync::Mutex::new(std::collections::HashMap::new()),
            permitted_tools: permitted.clone(),
        }));
'''
new_block = new_block.replace("\n", nl)
content = content[:ai] + new_block + content[ai + len(anchor):]

with io.open(path, "w", encoding="utf-8", newline="") as f:
    f.write(content)
print("done")