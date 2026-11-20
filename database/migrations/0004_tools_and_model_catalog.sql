-- 0004_tools_and_model_catalog.sql
-- Additive migration:
--   * extends `models` with dynamic catalog fields (context, output limits,
--     input/output modalities, endpoint op, ordering, tool-calling support).
--   * adds tables for the first-party tool registry, per-user tool access,
--     tool usage accounting, global tool config, tool audit, and personal memory.
-- Preserves all existing rows and does not recreate any table.

PRAGMA user_version = 4;

-- ---------------------------------------------------------------------------
-- Extend `models`
-- ---------------------------------------------------------------------------
ALTER TABLE models ADD COLUMN context_window INTEGER;          -- nullable = unknown
ALTER TABLE models ADD COLUMN max_output_tokens INTEGER;       -- nullable = unknown
ALTER TABLE models ADD COLUMN endpoint_operation TEXT NOT NULL DEFAULT 'chat'; -- chat | image_generation | image_editing | video_generation | audio_generation | audio_transcription | embeddings
ALTER TABLE models ADD COLUMN input_modalities TEXT NOT NULL DEFAULT '["text"]';  -- JSON array: text,image,video
ALTER TABLE models ADD COLUMN output_modalities TEXT NOT NULL DEFAULT '["text"]'; -- JSON array: text,image,video,audio
ALTER TABLE models ADD COLUMN supports_streaming INTEGER NOT NULL DEFAULT 1;
ALTER TABLE models ADD COLUMN supports_tools INTEGER NOT NULL DEFAULT 0;
ALTER TABLE models ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0;
ALTER TABLE models ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;
ALTER TABLE models ADD COLUMN provider_metadata TEXT;           -- arbitrary provider capability JSON, nullable

-- ---------------------------------------------------------------------------
-- Tools (first-party registry)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tools (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    tool_id         TEXT NOT NULL UNIQUE,          -- stable identifier, e.g. 'web_search'
    display_name    TEXT NOT NULL,
    description     TEXT NOT NULL,
    enabled         INTEGER NOT NULL DEFAULT 0,    -- global availability (admin)
    default_enabled_for_user INTEGER NOT NULL DEFAULT 1,
    max_calls_per_turn INTEGER NOT NULL DEFAULT 5,
    timeout_seconds  INTEGER NOT NULL DEFAULT 30,
    settings        TEXT,                          -- JSON object, e.g. {"max_credits_per_user":50}
    created_at      INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at      INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Seed the tool registry. New tools start disabled until an admin enables them.
INSERT OR IGNORE INTO tools (tool_id, display_name, description, enabled, default_enabled_for_user, max_calls_per_turn, timeout_seconds)
VALUES
    ('web_search',   'Web search',     'Search the web using Tavily and return cited results.', 0, 1, 5, 30),
    ('calculator',   'Calculator',     'Perform safe server-side arithmetic and math functions.', 0, 1, 5, 10),
    ('date_time',    'Date and time',  'Current date/time, timezone info, and date arithmetic.', 0, 1, 5, 10),
    ('unit_converter','Unit converter', 'Convert between units (length, weight, temperature, etc).', 0, 1, 5, 10),
    ('weather',      'Weather',        'Current weather / forecast via Open-Meteo.', 0, 1, 5, 30),
    ('personal_memory','Personal memory','Save, search and recall the user''s saved memories.', 0, 1, 5, 10),
    ('conversation_search','Search conversations','Full-text search of the user''s own conversations.', 0, 1, 5, 10),
    ('file_analysis', 'File analysis',  'Extract and analyze text from an uploaded file.', 0, 1, 5, 60),
    ('ask_user',     'Ask the user',   'Request additional information from the user.', 0, 1, 5, 300),
    ('generate_image','Generate image', 'Create an image with a configured image-generation model.', 0, 0, 3, 180),
    ('generate_video','Generate video', 'Generate a video with a configured video-generation model.', 0, 0, 2, 600),
    ('python_sandbox','Python sandbox', 'Run Python in an isolated sandbox. DISABLED until sandbox exists.', 0, 0, 2, 30),
    ('document_creation','Create document','Generate a PDF/DOCX/XLSX/CSV/TXT document attachment.', 0, 1, 3, 120);

-- ---------------------------------------------------------------------------
-- user_tool_access (per-user tool permissions)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS user_tool_access (
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    tool_id     TEXT NOT NULL,
    enabled     INTEGER NOT NULL DEFAULT 1,   -- OVERRIDE for the given user
    is_override INTEGER NOT NULL DEFAULT 0,   -- 0 = inherit global default, 1 = explicit override
    updated_by  INTEGER REFERENCES users(id),
    updated_at  INTEGER NOT NULL DEFAULT (unixepoch()),
    PRIMARY KEY (user_id, tool_id)
);

-- ---------------------------------------------------------------------------
-- tool_usage (per-call accounting + errors)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tool_usage (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    tool_id     TEXT NOT NULL,
    status      TEXT NOT NULL,               -- running | completed | failed | cancelled
    args_snapshot TEXT,                      -- redacted-ish snapshot, never secrets
    error       TEXT,
    started_at  INTEGER NOT NULL,
    finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_tool_usage_user ON tool_usage(user_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_tool_usage_tool ON tool_usage(tool_id, started_at DESC);

-- ---------------------------------------------------------------------------
-- conversations/messages: references for tool results & memory
-- ---------------------------------------------------------------------------
-- (no schema change needed for tool results; conversations already have id/title)

-- ---------------------------------------------------------------------------
-- personal_memory (scoped to a user)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS personal_memory (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    key         TEXT NOT NULL,
    value       TEXT NOT NULL,
    note        TEXT,
    created_at  INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at  INTEGER NOT NULL DEFAULT (unixepoch()),
    UNIQUE (user_id, key)
);
CREATE INDEX IF NOT EXISTS idx_memory_user ON personal_memory(user_id);

-- ---------------------------------------------------------------------------
-- conversation FTS index (searchable, user-scoped)
-- ---------------------------------------------------------------------------
CREATE VIRTUAL TABLE IF NOT EXISTS conversation_messages_fts USING fts5(
    content,
    conversation_id UNINDEXED,
    user_id UNINDEXED,
    content=''
);

-- ---------------------------------------------------------------------------
-- tool_admin_audit (audit of admin tool changes)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tool_admin_audit (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    admin_user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    action          TEXT NOT NULL,
    target          TEXT,
    details         TEXT,
    created_at      INTEGER NOT NULL DEFAULT (unixepoch())
);

-- ---------------------------------------------------------------------------
-- tool_cache (per-user query/result cache, e.g. to reduce Tavily credits)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tool_cache (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind        TEXT NOT NULL,
    query       TEXT NOT NULL,
    value       TEXT NOT NULL,
    created_at  INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_tool_cache_lookup
    ON tool_cache(user_id, kind, query, created_at);