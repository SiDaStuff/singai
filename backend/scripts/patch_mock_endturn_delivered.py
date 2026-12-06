#!/usr/bin/env python3
"""Update the mock provider so sentinels that deliver a complete final answer
also emit the exclusive `end_turn` call (the new model-declared-finality
contract)."""
import io

path = r"backend\src\providers\mock.rs"
with io.open(path, "r", encoding="utf-8", newline="") as f:
    content = f.read()
nl = "\r\n" if "\r\n" in content else "\n"

old = """        // A nudged pass must not re-propose the tool (it would loop).
        let tool_calls = if nudged { Vec::new() } else { tool_calls };"""

new = """        // A nudged pass must not re-propose the tool (it would loop).
        let mut tool_calls = if nudged { Vec::new() } else { tool_calls };
        // Model-declared finality: a sentinel that delivers its COMPLETE final
        // answer (a nudged pass that wrote the real answer, or a think_recover
        // completion) ends the turn explicitly via the exclusive `end_turn` tool.
        // Without this, the loop would keep nudging (the model never says it is
        // done), spinning to the no-progress cap instead of terminating on the
        // model's own signal.
        let delivered_final = nudged
            && (nudge_test
                || continue_test
                || think_recover
                || request
                    .messages
                    .iter()
                    .any(|m| m.content.to_lowercase().contains("stalktest")));
        if delivered_final {
            tool_calls.push(ProviderToolCall {
                id: "call_mock_end_turn_delivered".into(),
                name: crate::tools::definitions::end_turn::END_TURN_TOOL.to_string(),
                arguments: "{}".to_string(),
            });
        }"""
old = old.replace("\n", nl)
new = new.replace("\n", nl)

count = content.count(old)
print("occurrences:", count)
assert count == 1, "expected exactly one occurrence"
content = content.replace(old, new)
with io.open(path, "w", encoding="utf-8", newline="") as f:
    f.write(content)
print("done")