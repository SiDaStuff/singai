-- 0007_network_and_file_tools.sql
-- Additive migration.
--
-- Enables the first-party tools that talk to external/config-backed services,
-- applied AFTER the tool-calling core (0005). These were left off in 0005 so the
-- core loop ships first; this additive migration turns them on for the final
-- milestone state. It never edits an already-applied migration.
--
--   * web_search (Tavily)      — enabled globally; self-reports "not configured"
--                                until the owner sets TAVILY_API_KEY.
--   * file_analysis            — enabled; reads server-stored, MIME/size-validated
--                                attachments and extracts text for text-based
--                                formats (rejects binary PDF/DOCX/XLSX until a
--                                safe parser lands).
--   * weather (Open-Meteo)     — enabled; external network call.
--
-- Still deliberately disabled (infra-gated): generate_image (needs a configured
-- image model), generate_video, python_sandbox, document_creation.

PRAGMA user_version = 7;

UPDATE tools SET enabled = 1, updated_at = unixepoch()
WHERE tool_id IN (
    'web_search',
    'file_analysis',
    'weather'
);