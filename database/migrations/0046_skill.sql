-- Read-only guides are built into the backend and use normal tool permissions.
PRAGMA user_version = 46;
INSERT OR IGNORE INTO tools (tool_id, display_name, description, enabled, default_enabled_for_user, max_calls_per_turn, timeout_seconds)
VALUES ('skill', 'Skills', 'Load relevant built-in guides automatically or on request to improve work on specialized tasks.', 1, 1, 4, 3);
