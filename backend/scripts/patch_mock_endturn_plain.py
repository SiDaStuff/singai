#!/usr/bin/env python3
"""Make the mock behave like a real well-behaved model: after answering (no
wanted tool), it calls the exclusive `end_turn` to declare itself finished."""
import io

path = r"backend\src\providers\mock.rs"
with io.open(path, "r", encoding="utf-8", newline="") as f:
    content = f.read()
nl = "\r\n" if "\r\n" in content else "\n"

old = """    let Some(call) = wanted_tool(&wanted) else {
        return Vec::new();
    };"""

new = """    let Some(call) = wanted_tool(&wanted) else {
        // A well-behaved model answers and then declares itself done via the
        // exclusive `end_turn` tool. This is the ONLY way a tool-capable turn
        // ends on its own (model-declared finality). Offer end_turn when the
        // model supports tools; a tool-less path has no loop at all.
        if is_offered(crate::tools::definitions::end_turn::END_TURN_TOOL, tools) {
            return vec![ProviderToolCall {
                id: "call_mock_end_turn_plain".into(),
                name: crate::tools::definitions::end_turn::END_TURN_TOOL.to_string(),
                arguments: "{}".to_string(),
            }];
        }
        return Vec::new();
    };"""
old = old.replace("\n", nl)
new = new.replace("\n", nl)

count = content.count(old)
print("occurrences:", count)
assert count == 1, "expected exactly one occurrence"
content = content.replace(old, new)
with io.open(path, "w", encoding="utf-8", newline="") as f:
    f.write(content)
print("done")