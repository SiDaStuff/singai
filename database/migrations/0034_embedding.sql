-- 0034_embedding.sql
-- Additive migration: embedding-indexed document Q&A.
--
-- When an administrator configures an embedding model (Admin → Embedding
-- settings), the backend extracts text from attached documents (PDF, DOCX,
-- XLSX, PPTX, ODT, ODS, RTF and text/code formats), chunks it, embeds each
-- chunk via the configured OpenAI-compatible embeddings endpoint, and stores
-- the vectors here so the `search_attachments` tool can retrieve the most
-- relevant passages for a question about an attached file.
--
-- Chunks are scoped to (user, conversation) and cascade-deleted with their
-- conversation, so account/conversation isolation and lifecycle are preserved.

PRAGMA user_version = 34;

CREATE TABLE IF NOT EXISTS embedding_chunks (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id         INTEGER NOT NULL,
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    attachment_id   TEXT    NOT NULL,     -- stable client/server attachment id
    filename        TEXT    NOT NULL,
    mime            TEXT    NOT NULL DEFAULT '',
    chunk_index     INTEGER NOT NULL,
    content         TEXT    NOT NULL,     -- chunk text (the retrievable passage)
    vector          TEXT    NOT NULL,     -- JSON array of floats
    model           TEXT    NOT NULL DEFAULT '',  -- embedding model that produced the vector
    created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_embedding_chunks_conv
    ON embedding_chunks(user_id, conversation_id);
CREATE INDEX IF NOT EXISTS idx_embedding_chunks_att
    ON embedding_chunks(user_id, conversation_id, attachment_id);

-- The `search_attachments` tool is offered to the model only when an embedding
-- model is configured (gated in the executor like web_search), but it still
-- needs an explicit row so admins can see/toggle it and the registry's
-- enable-state cache works.
INSERT OR IGNORE INTO tools (tool_id, display_name, description, enabled, default_enabled_for_user, max_calls_per_turn, timeout_seconds)
VALUES ('search_attachments', 'Search attachments',
        'Search the text of files attached to this conversation using the configured embedding model.',
        1, 1, 8, 45);