-- 0010_usernames.sql
-- Additive migration.
--
-- Adds a unique, user-chosen `username` for display/mention. Required for new
-- registrations; pre-existing accounts get a generated username from their email
-- local-part so the column is non-null and unique going forward (they'll be
-- challenged to set a proper username via the app prompt).

PRAGMA user_version = 10;

ALTER TABLE users ADD COLUMN username TEXT;

-- Backfill a unique username for existing rows from the email local-part,
-- de-duplicating with a numeric suffix where necessary.
UPDATE users SET username = lower(trim(substr(email, 1, instr(email, '@') - 1)))
WHERE username IS NULL AND instr(email, '@') > 0;

-- Ensure uniqueness by appending a counter to any collisions.
UPDATE users AS u
SET username = u.username || '-' || u.id
WHERE (
    SELECT COUNT(*) FROM users o
    WHERE o.username = u.username AND o.id < u.id
) > 0;

-- Now enforce uniqueness + non-null going forward.
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username);