-- Rename the client-side Pyodide tool to the user-facing "run_python" name.
PRAGMA user_version = 43;
UPDATE tools
SET tool_id = 'run_python', display_name = 'Run Python',
    description = 'Run a short Python 3 snippet in the browser via Pyodide (WebAssembly). Executes locally with no network access. Use for computation and data transformations.'
WHERE tool_id = 'run_python_browser';
INSERT OR IGNORE INTO user_tool_access (user_id, tool_id, enabled, is_override, updated_by, updated_at)
SELECT user_id, 'run_python', enabled, is_override, updated_by, updated_at FROM user_tool_access WHERE tool_id = 'run_python_browser';
DELETE FROM user_tool_access WHERE tool_id = 'run_python_browser';
UPDATE tool_usage SET tool_id = 'run_python' WHERE tool_id = 'run_python_browser';
INSERT OR IGNORE INTO tools (tool_id, display_name, description, enabled, default_enabled_for_user, max_calls_per_turn, timeout_seconds)
VALUES ('run_python', 'Run Python', 'Run a short Python 3 snippet in the browser via Pyodide (WebAssembly). Executes locally with no network access. Use for computation and data transformations.', 1, 1, 4, 60);
