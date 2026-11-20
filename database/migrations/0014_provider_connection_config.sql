-- 0014_provider_connection_config.sql
-- Add operator-configurable settings to provider connections.
-- Existing per-user credential ownership is preserved; the admin routes manage
-- the owner's row, and API keys remain encrypted in the existing credential column.

PRAGMA user_version = 14;

ALTER TABLE provider_connections ADD COLUMN base_url TEXT;
ALTER TABLE provider_connections ADD COLUMN default_model TEXT;
ALTER TABLE provider_connections ADD COLUMN timeout_seconds INTEGER NOT NULL DEFAULT 120;
ALTER TABLE provider_connections ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 3;
ALTER TABLE provider_connections ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1;
