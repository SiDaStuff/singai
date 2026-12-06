"""Patch mock.rs so thinkrecover's FIRST pass does not call end_turn.

The unmatched-user else-block returns end_turn for any tool-capable model that
has no wanted tool. thinkrecover needs the backend to NUDGE first (thinking-only
stall), then deliver the recovery answer + end_turn on the nudged pass.
"""
import io

p = "src/providers/mock.rs"
s = io.open(p, encoding="utf-8").read()

old = """    let Some(call) = wanted_tool(&wanted) else {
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

new = """    let Some(call) = wanted_tool(&wanted) else {
        // thinkrecover: the FIRST pass reasons without answering (a thinking-only
        // stall) so the backend nudges; the NUDGED pass then writes the recovery
        // answer and delivered_final ends the turn with end_turn. Returning
        // end_turn here would skip the nudge and drop the recovery text.
        let think_recover_first = request.messages.iter().any(|m| {
            m.role == ChatRole::User
                && m.content.to_lowercase().contains("thinkrecover")
        }) && !request.messages.iter().any(|m| {
            m.role == ChatRole::System
                && (m.content.contains("may still be incomplete")
                    || m.content.contains("COMPLETE final answer")
                    || m.content.contains("You have not called end_turn yet")
                    || m.content.contains("finished reasoning without calling a tool"))
        });
        if think_recover_first {
            return Vec::new();
        }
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

if old in s:
    s = s.replace(old, new, 1)
    io.open(p, "w", encoding="utf-8", newline="").write(s)
    print("REPLACED")
else:
    print("NOT FOUND")