-- Desktop-only MCP bridge. Availability also requires the stateless MCP marker.
PRAGMA user_version = 39;
INSERT OR IGNORE INTO tools (tool_id, display_name, description, enabled, default_enabled_for_user, max_calls_per_turn, timeout_seconds)
VALUES ('discover_mcp', 'Discover MCP servers', 'Inspect locally configured Workspace MCP capabilities and tools.', 1, 1, 20, 240),
       ('mcp_request', 'MCP request', 'Request an approved operation through the Workspace MCP client.', 1, 1, 40, 240);
