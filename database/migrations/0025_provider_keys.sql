-- 0025_provider_keys.sql
-- Additive migration.
--
-- Allows an administrator to store MANY API keys for one provider. Auto mode
-- routes through them: on a transient failure (429/503/connection refused) it
-- silently tries the next key instead of breaking the stream with a hard error.
-- Keys are encrypted at rest with the master key (same as endpoint keys).
-- Every key belongs to exactly one provider (endpoint name). Rows are ordered
-- by `priority` (1 = tried first); within the same priority, `created_at` is the
-- tie-break.

PRAGMA user_version = 25;

CREATE TABLE IF NOT EXISTS provider_keys (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    provider          TEXT NOT NULL,
    label             TEXT,
    encrypted_credentials TEXT NOT NULL,
    priority          INTEGER NOT NULL DEFAULT 10,
    created_at        INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at        INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_provider_keys_provider ON provider_keys(provider);
CREATE INDEX IF NOT EXISTS idx_provider_keys_priority ON provider_keys(provider, priority);
