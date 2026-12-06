#!/usr/bin/env python3
"""Replace subagent tools_for with permitted_tools-based implementation."""
import io

path = r"backend\src\subagent.rs"
with io.open(path, "r", encoding="utf-8", newline="") as f:
    content = f.read()

old = '''    /// Build the `ToolSpec` list a subagent may call. Every role gets the full
    /// toolset (same as the main agent), with two carve-outs:
    ///   * Desktop project/agent (file+shell) tools are offered only when the
    ///     turn reports an open desktop project (`has_desktop_project`),
    ///     mirroring the main loop's gating.
    ///   * `delegate_to_agent` / `ask_user` are never offered (depth 1 + the
    ///     subagent must not pause the turn).
    fn tools_for(&self, role: Role) -> Vec<ToolSpec> {
        let mut out = Vec::new();
        let push = |id: &str, out: &mut Vec<ToolSpec>| {
            if let Some(tool) = self.tools.get(id) {
                if let Some(schema) = self.tools.schema(id) {
                    out.push(ToolSpec {
                        name: id.to_string(),
                        description: tool.description.to_string(),
                        parameters: schema,
                    });
                }
            }
        };
        for id in role.allowed_tools() {
            // Desktop project/agent tools need an open desktop project on this
            // turn; without one they would fail client-side ("no project open").
            let is_desktop = DESKTOP_PROJECT_TOOLS.contains(&id) || DESKTOP_AGENT_TOOLS.contains(&id);
            if is_desktop && !self.has_desktop_project {
                continue;
            }
            push(id, &mut out);
        }
        out
    }'''

new = '''    /// Build the `ToolSpec` list a subagent may call. Every role gets the SAME
    /// tools as the main agent for this turn (Claude Code style): the runner's
    /// `permitted_tools` list is the main loop's permission-gated set (user
    /// permission + DB enable + infra + desktop-project gating already applied),
    /// minus three turn-level controls:
    ///   * `end_turn` — a subagent may not end the whole turn.
    ///   * `ask_user` — a subagent may not pause the whole turn.
    ///   * `delegate_to_agent` — delegation depth stays at 1.
    fn tools_for(&self, _role: Role) -> Vec<ToolSpec> {
        let mut out = Vec::new();
        for (id, schema) in &self.permitted_tools {
            // Never let a subagent reach the turn-level controls above, even if
            // the main agent's permitted set somehow contained them.
            let is_control = crate::tools::definitions::end_turn::is_end_turn(id)
                || id == "ask_user"
                || id == "delegate_to_agent";
            if is_control {
                continue;
            }
            if let Some(tool) = self.tools.get(id) {
                out.push(ToolSpec {
                    name: id.clone(),
                    description: tool.description.to_string(),
                    parameters: schema.clone(),
                });
            }
        }
        out
    }'''

old = old.replace("\n", "\r\n")
new = new.replace("\n", "\r\n")

count = content.count(old)
print("occurrences:", count)
if count != 1:
    raise SystemExit("expected exactly one occurrence")
content = content.replace(old, new)
with io.open(path, "w", encoding="utf-8", newline="") as f:
    f.write(content)
print("replaced ok")