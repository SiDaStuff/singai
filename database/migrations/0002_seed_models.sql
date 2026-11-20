-- 0002_seed_models.sql
-- Seed the initial model catalog.
--
-- The `logfare/auto` model is the documented default for new accounts and is
-- always present. The mock model is also seeded so development works out of
-- the box; it is not accessible in production because the mock provider is
-- never registered there (model access is enforced against a live provider
-- registry at request time).

PRAGMA user_version = 2;

INSERT OR IGNORE INTO models (provider, model_identifier, display_name, enabled, capabilities)
VALUES
    ('logfare', 'auto', 'Logfare Auto', 1, '["chat","streaming"]'),
    ('mock',    'auto', 'Mock Assistant (dev)', 0, '["chat","streaming"]');

-- Backfill user_model_access for any users who already exist (none at first
-- run, but keeps idempotency safe if this migration is applied late).
INSERT OR IGNORE INTO user_model_access (user_id, model_id)
SELECT u.id, m.id
FROM users u
JOIN models m ON m.provider = 'logfare' AND m.model_identifier = 'auto';