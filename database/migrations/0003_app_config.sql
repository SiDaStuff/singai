-- 0003_app_config.sql
-- Simple key/value store for administrator-tunable app settings.
-- Sensitive settings remain in environment variables; this table is only for
-- values admins can change at runtime (e.g. the default model for new users).

PRAGMA user_version = 3;

CREATE TABLE IF NOT EXISTS app_config (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Seed with the default model matching the documented trial default.
INSERT OR IGNORE INTO app_config (key, value) VALUES ('default_model', 'logfare/auto');