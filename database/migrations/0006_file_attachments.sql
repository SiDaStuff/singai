-- 0006_file_attachments.sql
-- Additive migration.
--
-- Persists media/attachments that accompany a user message so first-party tools
-- (file_analysis) can read them server-side under the same ownership checks as
-- the message. Additive and idempotent: creates one new table; it never drops or
-- alters existing tables, and never touches user data.

PRAGMA user_version = 6;

-- One row per uploaded attachment, owned via its message (which is owned by its
-- conversation/user). Bytes are stored as-is (validated upstream: MIME allowlist
-- + size cap). `file_analysis` reads these and extracts text; it never executes
-- the bytes.
CREATE TABLE IF NOT EXISTS message_attachments (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id  INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    mime        TEXT NOT NULL,
    size        INTEGER NOT NULL,
    bytes       BLOB NOT NULL,            -- raw bytes, validated upstream
    created_at  INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_attachment_message ON message_attachments(message_id);
CREATE INDEX IF NOT EXISTS idx_attachment_user   ON message_attachments(user_id);