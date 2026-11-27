-- 0018_credit_wallet.sql
-- Additive migration: model-weighted credit wallet (Phase 2).
--
-- Design:
--   * `credit_lots` holds spendable credit in MICRO-credits (1 credit =
--     1_000_000), one row per grant/allowance with its own expiration. Spending
--     consumes the earliest-expiring lot first.
--   * `credit_ledger` is the immutable, append-only audit trail. Every balance
--     change (grant, allowance, adjustment, revocation, reservation, settlement,
--     release, expiry) is one row. Rows are never updated or deleted.
--   * `credit_reservations` holds credits set aside before an inference pass and
--     settled against actual usage afterwards. It is deliberately SEPARATE from
--     `usage_reservations` (the request-count system), which is unchanged.
--
-- All amounts are micro-credits so the arithmetic stays exact integer math.
-- Nothing here stores conversation content.

PRAGMA user_version = 18;

-- ---------------------------------------------------------------------------
-- credit_lots — spendable credit, one row per source with its own expiration.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS credit_lots (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    -- monthly_allowance | admin_grant | adjustment
    source          TEXT    NOT NULL,
    -- Remaining unspent micro-credits in this lot. Never negative.
    remaining       INTEGER NOT NULL CHECK (remaining >= 0),
    -- Original amount, for audit/display. Never mutated.
    original_amount INTEGER NOT NULL,
    -- NULL = never expires. Otherwise unix epoch seconds.
    expires_at      INTEGER,
    -- For monthly allowances: the period key (e.g. 2026-11) so a reset can be
    -- idempotent and a period is never granted twice.
    period_key      TEXT,
    -- Optional admin note / reason.
    note            TEXT,
    created_at      INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at      INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_credit_lots_spend
    ON credit_lots(user_id, expires_at, id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_credit_lots_period
    ON credit_lots(user_id, source, period_key)
    WHERE period_key IS NOT NULL;

-- ---------------------------------------------------------------------------
-- credit_ledger — immutable, append-only audit trail of every balance change.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS credit_ledger (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    -- allowance | grant | adjustment | revoke | reserve | settle | release | expire
    entry_type      TEXT    NOT NULL,
    -- Signed change to the user's spendable balance, in micro-credits. Positive
    -- for credits added, negative for credits consumed/removed. Reservations move
    -- credits out of spendable into reserved, so they are negative here.
    amount          INTEGER NOT NULL,
    -- Lot this entry applies to, when it targets one lot.
    lot_id          INTEGER REFERENCES credit_lots(id) ON DELETE SET NULL,
    -- Reservation this entry belongs to, when it is a reserve/settle/release.
    reservation_id  TEXT,
    -- Idempotency key: a repeated event with the same key is a no-op.
    idempotency_key TEXT,
    -- Correlates with `inference_usage_records.request_id` for charges.
    request_id      TEXT,
    -- Free-form, content-free metadata (e.g. {"pass_index": 2}).
    details         TEXT,
    created_at      INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_credit_ledger_idem
    ON credit_ledger(idempotency_key)
    WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_credit_ledger_user
    ON credit_ledger(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_credit_ledger_request
    ON credit_ledger(request_id);

-- ---------------------------------------------------------------------------
-- credit_reservations — credits set aside before an inference pass.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS credit_reservations (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    -- Client-generated id; unique so a retried request cannot double-reserve.
    reservation_id  TEXT    NOT NULL UNIQUE,
    user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    request_id      TEXT    NOT NULL,
    -- Reserved micro-credits.
    amount          INTEGER NOT NULL CHECK (amount >= 0),
    -- reserved | settled | released
    status          TEXT    NOT NULL DEFAULT 'reserved',
    -- Actual charged amount once settled (micro-credits).
    settled_amount  INTEGER,
    -- Which lots the reservation drew from, as JSON [{lot_id, amount}], so a
    -- release can return credits to the exact lots they came from.
    lot_allocations TEXT,
    created_at      INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at      INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_credit_reservations_user
    ON credit_reservations(user_id, status);
CREATE INDEX IF NOT EXISTS idx_credit_reservations_request
    ON credit_reservations(request_id);

-- ---------------------------------------------------------------------------
-- credit_allowances — configurable recurring monthly allowance per user.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS credit_allowances (
    user_id         INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    -- Monthly allowance in micro-credits. 0 = no allowance.
    monthly_amount  INTEGER NOT NULL DEFAULT 0,
    -- Whether the allowance is active.
    enabled         INTEGER NOT NULL DEFAULT 1,
    -- Last period key granted (e.g. 2026-11), so a reset is idempotent.
    last_period_key TEXT,
    updated_at      INTEGER NOT NULL DEFAULT (unixepoch())
);
