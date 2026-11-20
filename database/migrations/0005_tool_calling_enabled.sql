-- 0005_tool_calling_enabled.sql
-- Additive migration.
--
-- Turns on model-driven tool calling for the app's chat models and enables the
-- batch of safe, first-party default tools so the tool-call orchestration loop
-- is active. Additive and idempotent: it only updates existing rows / inserts
-- grants; it never deletes data, recreates tables, or changes quotas.
--
-- What is enabled here and why:
--   * `supports_tools = 1` for the chat models (logfare/auto, mock/auto). This is
--     the model-catalog gate the generator checks before offering tools.
--   * Safe, local, non-credential tools enabled globally: calculator, date_time,
--     unit_converter, personal_memory, conversation_search, ask_user.
--   * Deliberately LEFT OFF (stay disabled unless the operator enables them):
--       - web_search      (requires TAVILY_API_KEY / future budget)
--       - weather         (external network call; enable when desired)
--       - file_analysis   (awaits an upload/mime pipeline)
--       - generate_image  (requires a configured image-generation model)
--       - generate_video / python_sandbox / document_creation (infra-gated)

PRAGMA user_version = 5;

-- Card: mark the default chat models as tool-capable.
UPDATE models SET supports_tools = 1, output_modalities = '["text"]'
WHERE (provider = 'logfare' AND model_identifier = 'auto')
   OR (provider = 'mock'    AND model_identifier = 'auto');

-- Enable the safe default tools globally.
UPDATE tools SET enabled = 1, updated_at = unixepoch()
WHERE tool_id IN (
    'calculator',
    'date_time',
    'unit_converter',
    'personal_memory',
    'conversation_search',
    'ask_user'
);