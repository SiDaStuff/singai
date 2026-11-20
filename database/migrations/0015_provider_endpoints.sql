-- 0015_provider_endpoints.sql
-- Additive migration.
--
-- Provider routing is unified: every inference endpoint (Logfare, FreeInference,
-- and any endpoint an administrator adds) is described by ONE row in
-- `provider_connections` and driven by ONE OpenAI-compatible adapter. This
-- migration adds the columns needed to manage an arbitrary endpoint from the
-- admin UI:
--
--   * `label`            — human name shown in the admin UI / errors.
--   * `extra_headers`    — JSON object of additional request headers (never logged).
--   * `sort_order`       — display order in the admin list.
--   * `notes`            — free-form operator note.
--
-- Existing rows keep working: every new column is nullable or has a default, and
-- the two built-in providers are backfilled with their historical defaults.
PRAGMA user_version = 15;

ALTER TABLE provider_connections ADD COLUMN label TEXT;
ALTER TABLE provider_connections ADD COLUMN extra_headers TEXT;
ALTER TABLE provider_connections ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;
ALTER TABLE provider_connections ADD COLUMN notes TEXT;

-- Backfill the built-in endpoints so the admin UI shows friendly names.
UPDATE provider_connections SET label = 'Logfare' WHERE provider = 'logfare' AND label IS NULL;
UPDATE provider_connections SET label = 'FreeInference' WHERE provider = 'freeinference' AND label IS NULL;
UPDATE provider_connections SET sort_order = 10 WHERE provider = 'logfare' AND sort_order = 0;
UPDATE provider_connections SET sort_order = 20 WHERE provider = 'freeinference' AND sort_order = 0;

-- The unique constraint was (user_id, provider); admin-managed endpoints are
-- global (one row per provider name), so add a unique index on provider alone.
-- Existing data already satisfies it (one owner row per provider).
CREATE UNIQUE INDEX IF NOT EXISTS idx_provider_connections_provider
    ON provider_connections(provider);
