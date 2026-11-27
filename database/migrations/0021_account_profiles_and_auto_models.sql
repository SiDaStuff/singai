-- 0021_account_profiles_and_auto_models.sql
-- Additive migration.
--
-- Adds:
--   * `users.name` — a human display name, deliberately SEPARATE from the unique
--     `username` handle. `username` stays the unique login/mention handle; `name`
--     is what the assistant and UI address the person by, and it may be changed
--     freely (no uniqueness constraint).
--   * Onboarding state — every account must complete onboarding before it is
--     considered verified: accepting the terms + privacy policy, learning how the
--     assistant works (local chats), choosing an agent personality, and choosing
--     whether personalization (name + saved memory) is on.
--   * `auto_models` — the administrator-approved set of models Auto mode may pick
--     from. An empty table means "no restriction" (every granted model is
--     eligible), which preserves the previous behaviour.
--
-- Also retires the legacy trial/daily request counters and the per-user output
-- cap: those columns are kept (SQLite cannot drop them cheaply and older rows
-- still reference them) but are set to -1 (unlimited) and are no longer enforced
-- or shown anywhere. Credit balances are the only spend control.

PRAGMA user_version = 21;

-- ---------------------------------------------------------------------------
-- users: display name + onboarding
-- ---------------------------------------------------------------------------
ALTER TABLE users ADD COLUMN name TEXT;

-- Backfill the display name from the existing username so every account has one.
UPDATE users SET name = username WHERE name IS NULL OR trim(name) = '';

ALTER TABLE users ADD COLUMN onboarding_completed_at INTEGER;
ALTER TABLE users ADD COLUMN terms_accepted_at INTEGER;
ALTER TABLE users ADD COLUMN privacy_accepted_at INTEGER;

-- Agent personality chosen during onboarding. One of:
--   balanced | concise | friendly | professional | creative
ALTER TABLE users ADD COLUMN personality TEXT NOT NULL DEFAULT 'balanced';

-- Whether the assistant may use the user's name and saved memory.
ALTER TABLE users ADD COLUMN personalization_enabled INTEGER NOT NULL DEFAULT 1;

-- ---------------------------------------------------------------------------
-- auto_models: administrator-approved Auto candidates
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS auto_models (
    model_id   INTEGER PRIMARY KEY REFERENCES models(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- ---------------------------------------------------------------------------
-- Retire trial/daily request limits and the per-user output cap.
-- -1 means "no limit" everywhere in the codebase.
-- ---------------------------------------------------------------------------
UPDATE user_limits
SET trial_request_limit = -1,
    daily_request_limit = -1,
    max_output_tokens = -1,
    updated_at = unixepoch();
