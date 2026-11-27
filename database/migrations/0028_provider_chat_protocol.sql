-- Additive migration: select the chat API wire protocol per inference endpoint.
-- Existing providers continue using Chat Completions unless explicitly changed.
PRAGMA user_version = 28;

ALTER TABLE provider_connections
    ADD COLUMN chat_protocol TEXT NOT NULL DEFAULT 'chat_completions';
