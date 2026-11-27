-- 0019_usage_admin.sql
-- Additive migration: admin controls, account initialization, and overage audit.
--
-- Adds:
--   * `credit_overage` — uncollected credit when actual usage exceeded both the
--     reservation and the remaining balance. Balances stay nonnegative; the
--     discrepancy is recorded here so administrators can see it.
--   * `credit_initializations` — one row per (user, period) initialization, so
--     the admin "initialize existing accounts" action is idempotent and cannot
--     grant a duplicate allowance.
--
-- Configuration lives in the existing `app_config` key/value table:
--   * `credit_default_monthly_allowance` — micro-credits granted per month to
--     new accounts (and to existing accounts on initialization).
--   * `credit_warning_threshold_pct` — percentage of allowance at which the
--     account UI warns (default 80).
--
-- Nothing here stores conversation content.

PRAGMA user_version = 19;

-- ---------------------------------------------------------------------------
-- credit_overage — usage that could not be collected from the balance.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS credit_overage (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    request_id      TEXT    NOT NULL,
    reservation_id  TEXT,
    -- Uncollected micro-credits (always positive).
    amount          INTEGER NOT NULL CHECK (amount > 0),
    -- Whether an administrator has reviewed/settled this discrepancy.
    resolved        INTEGER NOT NULL DEFAULT 0,
    resolved_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
    resolved_at     INTEGER,
    created_at      INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_credit_overage_user
    ON credit_overage(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_credit_overage_open
    ON credit_overage(resolved, created_at DESC);

-- ---------------------------------------------------------------------------
-- credit_initializations — idempotent per-user, per-period initialization.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS credit_initializations (
    user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    period_key      TEXT    NOT NULL,
    amount          INTEGER NOT NULL,
    initialized_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at      INTEGER NOT NULL DEFAULT (unixepoch()),
    PRIMARY KEY (user_id, period_key)
);

-- Default monthly allowance (micro-credits). 0 = no automatic allowance.
INSERT OR IGNORE INTO app_config (key, value)
VALUES ('credit_default_monthly_allowance', '0');

-- Warn when this percentage of the allowance is consumed.
INSERT OR IGNORE INTO app_config (key, value)
VALUES ('credit_warning_threshold_pct', '80');
