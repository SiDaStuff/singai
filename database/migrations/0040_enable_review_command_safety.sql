-- 0040_enable_review_command_safety.sql
-- Enable the command-safety reviewer tool for the model.
--
-- `review_command_safety` was registered in the registry (and the desktop
-- system prompt instructs the model to call it before every `run_command`),
-- but it had NO seed row in the `tools` table. The registry treats a
-- registered tool with no row as DISABLED (see
-- backend/src/tools/registry.rs is_enabled: a tool with no `tools` row is
-- treated as disabled, not enabled — established in migration 0026), so the
-- model never saw it: in Auto mode it could not get the reviewer verdict the
-- prompt demands and desktop command work stalled on a blocked prerequisite.
--
-- This seeds the row enabled. The tool runs a fast, tool-less
-- CommandReviewer subagent over the command text and returns
-- allow | ask | block; the desktop Rust safety gate
-- (workspace/src-tauri/src/safety.rs) still hard-blocks destructive commands
-- and Ask mode still prompts the user, so this only reduces Auto-mode
-- friction — it never bypasses the last-line guard.

PRAGMA user_version = 40;

INSERT OR IGNORE INTO tools (tool_id, display_name, description, enabled, default_enabled_for_user, max_calls_per_turn, timeout_seconds)
VALUES ('review_command_safety', 'Review command safety', 'Before running a shell command in Auto mode, call this to get a fast verdict from a dedicated command-safety reviewer subagent (no tools, reads only the command). Result: a verdict of allow | ask | block. Act accordingly: allow → run it; ask → surface a user approval prompt and only proceed if approved; block → do NOT run it and tell the user why. Use it once per distinct command, not in a loop.',
        1, 1, 100, 60);
