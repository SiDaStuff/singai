-- 0031_transcription_feedback_support.sql
-- Additive migration for three features:
--   1. Audio transcription (`transcribe_audio` tool + admin model override key).
--   2. Message like/dislike feedback (admin-visible).
--   3. Support messages from users to admins (FAQ lives in the frontend only).
--
-- Transcription: the tool row is seeded DISABLED (like every first-party tool)
-- and becomes usable once an admin enables a model whose operations include
-- `audio_transcription` and grants it. `audio_transcription_model` is the admin
-- override knob (mirrors image_generation_model).

PRAGMA user_version = 31;

INSERT OR IGNORE INTO tools (tool_id, display_name, description, enabled, default_enabled_for_user, max_calls_per_turn, timeout_seconds)
VALUES ('transcribe_audio', 'Transcribe audio', 'Transcribe an attached audio recording to text with a speech-to-text model.', 1, 1, 3, 180);

INSERT OR IGNORE INTO app_config (key, value)
VALUES ('audio_transcription_model', '');

-- ---------------------------------------------------------------------------
-- Message feedback (like / dislike). One row per (user, message); the most
-- recent rating wins. `reason` is an optional free-text note. Ratings are tied
-- to the CLIENT message id + conversation (local-first: the server never stored
-- these messages), so rows carry the conversation/message ids as opaque text.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS message_feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    conversation_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    rating TEXT NOT NULL CHECK (rating IN ('like', 'dislike')),
    reason TEXT,
    model TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_message_feedback_user ON message_feedback (user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_message_feedback_rating ON message_feedback (rating, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_message_feedback_unique
    ON message_feedback (user_id, conversation_id, message_id);

-- ---------------------------------------------------------------------------
-- Support messages: a user submits a question/problem; admins see the inbox.
-- `status` tracks triage: open → resolved/dismissed. Spam protection is
-- enforced by the route (rate limit per user + length caps), not the schema.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS support_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
    admin_note TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_support_messages_status ON support_messages (status, created_at);
CREATE INDEX IF NOT EXISTS idx_support_messages_user ON support_messages (user_id, created_at);
