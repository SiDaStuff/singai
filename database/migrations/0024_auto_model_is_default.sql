-- 0024_auto_model_is_default.sql
-- Additive migration.
--
-- Ensures the `logfare/auto` model is marked as the default model (is_default=1)
-- so it's available to all users without requiring an explicit grant. The column
-- was added in 0004 with DEFAULT 0, but the seed in 0002 couldn't set it since
-- the column didn't exist yet.

PRAGMA user_version = 24;

UPDATE models SET is_default = 1
WHERE provider = 'logfare' AND model_identifier = 'auto';