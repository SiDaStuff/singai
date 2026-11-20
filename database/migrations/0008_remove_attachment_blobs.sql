-- 0008_remove_attachment_blobs.sql
-- Additive / data-cleaning migration.
--
-- Per the storage policy, Sing AI never permanently stores uploaded binary
-- content. This migration REMOVES all previously-persisted attachment BLOBs from
-- `message_attachments` (bytes) while preserving each attachment's minimal
-- metadata (name, media type, size) and its message/user relationships. After
-- this migration:
--   * no binary attachment content remains in the database;
--   * old attachments are not downloadable (their bytes are gone);
--   * message text, conversations, users and relationships are untouched.
--
-- Recommends (see docs): take a verified backup BEFORE the server first applies
-- this migration, since it irreversibly deletes binary content.

PRAGMA user_version = 8;

-- Rebuild `message_attachments` WITHOUT the `bytes` BLOB column.
-- Standard SQLite table-rebuild for dropping a column (ALTER DROP COLUMN is not
-- universally available and cannot reference page-reclaiming VACUUM anyway).
CREATE TABLE message_attachments_new (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id  INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    mime        TEXT NOT NULL,
    size        INTEGER NOT NULL,
    created_at  INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Copy metadata only; the `bytes` column is deliberately omitted (dropped).
INSERT INTO message_attachments_new (id, message_id, user_id, name, mime, size, created_at)
SELECT id, message_id, user_id, name, mime, size, created_at
FROM message_attachments;

DROP TABLE message_attachments;
ALTER TABLE message_attachments_new RENAME TO message_attachments;

CREATE INDEX IF NOT EXISTS idx_attachment_message ON message_attachments(message_id);
CREATE INDEX IF NOT EXISTS idx_attachment_user   ON message_attachments(user_id);