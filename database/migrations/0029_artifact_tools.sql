-- 0029_artifact_tools.sql
-- Additive migration.
--
-- Renames the persistent-file workspace from "documents" to "artifacts" and
-- adds richer per-part tooling on top of it. The legacy document tools
-- (create_document / read_document / edit_document) keep working and share the
-- SAME browser store as the new artifact tools — an existing saved document is
-- already an artifact. This migration only seeds the new tool ids that back the
-- expanded surface:
--
--   create_artifact         — write the complete file (replaces document tools)
--   read_artifact           — paged whole-file read
--   edit_artifact           — targeted exact-text replacement
--   list_artifact_sections  — index a file's headings/lines into sections
--   view_artifact_section   — read one section or one line range without the file
--   edit_artifact_section   — proximity-aware edit confined to one section
--
-- All six are locally executed (browser IndexedDB via the local-tool bridge) and
-- default-ON for users, mirroring the document tools, so the model can build and
-- refine a large file part-by-part without regenerating it or loading it whole.
--
-- Idempotent and non-destructive: INSERT OR IGNORE only adds the new rows.

PRAGMA user_version = 29;

INSERT OR IGNORE INTO tools (tool_id, display_name, description, enabled, default_enabled_for_user, max_calls_per_turn, timeout_seconds)
VALUES
    ('create_artifact',              'Create artifact',        'Save a COMPLETE persistent text file/artifact in the browser workspace.', 1, 1, 5, 30),
    ('read_artifact',                'Read artifact',          'Read an artifact created earlier in this conversation (paged).', 1, 1, 5, 30),
    ('edit_artifact',                'Edit artifact',          'Make a targeted text replacement in an artifact.', 1, 1, 5, 30),
    ('list_artifact_sections',       'List artifact sections', 'List the named sections/line ranges of an artifact.', 1, 1, 5, 30),
    ('view_artifact_section',        'View artifact section',  'Read one named section or line range of an artifact without loading it whole.', 1, 1, 5, 30),
    ('edit_artifact_section',        'Edit artifact section',  'Make a targeted, proximity-aware edit confined to one section of an artifact.', 1, 1, 5, 30);