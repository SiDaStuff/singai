#!/usr/bin/env python3
"""Add endturntest sentinel handling to the mock provider's decide_tool_calls."""
import io

path = r"backend\src\providers\mock.rs"
with io.open(path, "r", encoding="utf-8", newline="") as f:
    content = f.read()

nl = "\r\n" if "\r\n" in content else "\n"

anchor = "    let wanted = last.content.to_lowercase();"
ai = content.find(anchor)
print("anchor at:", ai)
assert ai >= 0, "anchor not found"

insert = (
    "    let wanted = last.content.to_lowercase();" + nl +
    "    // 'endturntest': a tool-capable model that runs a real tool, then on the next" + nl +
    "    // pass (tool result in hand) calls the exclusive end_turn to declare itself" + nl +
    "    // finished. Exercises the model-declared-finality loop: the turn ends only" + nl +
    "    // when the model says so via end_turn." + nl +
    "    if wanted.contains(\"endturntest\") {" + nl +
    "        // After real tool work (a calculator call), the next pass ends the turn" + nl +
    "        // explicitly via end_turn — the well-behaved model contract." + nl +
    "        let has_tool_result = request" + nl +
    "            .messages" + nl +
    "            .iter()" + nl +
    "            .any(|m| m.role == ChatRole::Tool);" + nl +
    "        if has_tool_result {" + nl +
    "            if is_offered(crate::tools::definitions::end_turn::END_TURN_TOOL, tools) {" + nl +
    "                return vec![ProviderToolCall {" + nl +
    "                    id: \"call_mock_end_turn\".into()," + nl +
    "                    name: crate::tools::definitions::end_turn::END_TURN_TOOL.to_string()," + nl +
    "                    arguments: \"{}\".to_string()," + nl +
    "                }];" + nl +
    "            }" + nl +
    "        } else {" + nl +
    "            // First user pass: run the calculator (real work)." + nl +
    "            if is_offered(\"calculator\", tools) {" + nl +
    "                return vec![ProviderToolCall {" + nl +
    "                    id: \"call_mock_endturn_calc\".into()," + nl +
    "                    name: \"calculator\".into()," + nl +
    "                    arguments: r#\"{\"expression\": \"2 + 2\"}\"#.into()," + nl +
    "                }];" + nl +
    "            }" + nl +
    "        }" + nl +
    "    }" + nl
)
content = content[:ai] + insert + content[ai + len(anchor):]

with io.open(path, "w", encoding="utf-8", newline="") as f:
    f.write(content)
print("done")