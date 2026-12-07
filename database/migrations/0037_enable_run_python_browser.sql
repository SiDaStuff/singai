-- 0037_enable_run_python_browser.sql
-- Enable the in-browser Python tool for the model.
--
-- `run_python_browser` was registered in the registry and listed in the media
-- capability group, but it had NO seed row in the `tools` table. The registry
-- treats a registered tool with no row as DISABLED (see
-- backend/src/tools/registry.rs is_enabled: a tool with no `tools` row is
-- treated as disabled, not enabled — established in migration 0026), so the
-- model never saw it, even though the local-tool bridge and the frontend
-- Pyodide executor were fully implemented.
--
-- This seeds the row enabled. Execution happens client-side in the browser via
-- the local-data tool bridge (`client_tool_request` / `POST /api/chat/tool-result`);
-- the backend `run` closure is a no-op safety net. The default for users is on,
-- consistent with the other browser-side tools (create_document & friends).

PRAGMA user_version = 37;

INSERT OR IGNORE INTO tools (tool_id, display_name, description, enabled, default_enabled_for_user, max_calls_per_turn, timeout_seconds)
VALUES ('run_python_browser', 'Run Python (in browser)', 'Run a short Python 3 snippet IN THE BROWSER via Pyodide (WebAssembly). Executes locally on the user''s device with no network access and is never sent to a server, so it is private and needs no server-side sandbox. First call loads Pyodide (~10MB); later calls are fast. Returns printed stdout/stderr. Use for computation, data transformations, and quick math. Standard python libs are available; pip installs are not.',
        1, 1, 4, 60);