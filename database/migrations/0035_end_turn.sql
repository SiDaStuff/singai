-- 0035_end_turn.sql
-- Additive migration: seed the `end_turn` control tool.
--
-- `end_turn` is the model's exclusive "I have finished answering" signal (see
-- backend/src/tools/definitions/end_turn.rs). It is NOT a user-facing capability:
-- it is the mechanism by which a tool-capable agent turn ends on its own, so it
-- must always be enabled and always offered to a model that supports tools.
-- The tool-call loop intercepts it as a control signal and never executes it as
-- a normal tool, so its `run` closure is a no-op safety net.
--
-- The 0026 migration established that every registered tool needs an explicit
-- seed row; without one it is treated as disabled. This adds that row. The
-- per-user `default_enabled_for_user` flag is irrelevant for a control signal
-- (it can never be invoked by the user), but kept consistent.

PRAGMA user_version = 35;

INSERT OR IGNORE INTO tools (tool_id, display_name, description, enabled, default_enabled_for_user, max_calls_per_turn, timeout_seconds)
VALUES ('end_turn', 'End turn', 'Exclusive control signal: the model declares itself finished answering. The tool loop intercepts this and ends the turn; it is never executed as a normal tool.', 1, 1, 1, 5);

-- Enable the subagent capability by default (the user asked for Claude Code style
-- subagents with the same capabilities as the main agent). Migration 0026 seeded
-- `delegate_to_agent` as disabled by policy; flip it on for both fresh and
-- existing installs (a disabled row is updated, a missing row is inserted).
INSERT INTO tools (tool_id, display_name, description, enabled, default_enabled_for_user, max_calls_per_turn, timeout_seconds)
VALUES ('delegate_to_agent', 'Delegate to subagent', 'Run a subtask in a specialist subagent (Researcher / Coder / Analyst / Reviewer) with the same tool access as the main agent.', 1, 1, 200, 750)
ON CONFLICT(tool_id) DO UPDATE SET
    enabled = 1,
    default_enabled_for_user = 1,
    max_calls_per_turn = 200,
    timeout_seconds = 750,
    updated_at = unixepoch();