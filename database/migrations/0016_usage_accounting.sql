-- 0016_usage_accounting.sql
-- Additive migration: provider-independent usage accounting.
--
-- Phase 1 of the model-weighted usage system. This adds the durable, auditable
-- per-inference ledger and the versioned per-model credit rate table. It does
-- NOT touch the existing request-count limits (`user_limits`,
-- `usage_reservations`, `usage_events`) — those keep working exactly as before.
--
-- Design notes:
--   * `inference_usage_records` stores ONE row per provider inference pass
--     (primary pass, tool follow-up, retry, ULTRA verify/review, concluding
--     pass, subagent). It never stores prompts, responses, tool output, or any
--     other conversation content — only token counts, model identity, and the
--     rate snapshot used to price the pass.
--   * The rate snapshot (`rate_version`, `input_rate`, `output_rate`,
--     `cached_input_rate`) is copied onto every record, so a later rate change
--     can never retroactively alter a historical charge.
--   * `weighted_credits` is stored in MICRO-credits (1 credit = 1_000_000) so
--     weighted calculations stay exact integer math with no float drift.
--   * `usage_source` distinguishes provider-reported usage from a labeled
--     estimate, so estimated rows are always identifiable after the fact.

PRAGMA user_version = 16;

-- ---------------------------------------------------------------------------
-- model_rates — versioned per-model credit rates.
--
-- `model_key` is `provider/identifier` (e.g. `logfare/auto`), or `*` for the
-- fallback rate applied to any model without an explicit row. Rates are
-- micro-credits per 1,000 tokens. A new rate is a NEW row with a higher
-- `rate_version`; existing rows are never mutated, which is what makes
-- historical charges immutable.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS model_rates (
    id                          INTEGER PRIMARY KEY AUTOINCREMENT,
    model_key                   TEXT    NOT NULL,
    rate_version                INTEGER NOT NULL,
    input_credits_per_1k        INTEGER NOT NULL,
    output_credits_per_1k       INTEGER NOT NULL,
    cached_input_credits_per_1k INTEGER NOT NULL DEFAULT 0,
    effective_from              INTEGER NOT NULL DEFAULT (unixepoch()),
    created_at                  INTEGER NOT NULL DEFAULT (unixepoch()),
    UNIQUE (model_key, rate_version)
);

CREATE INDEX IF NOT EXISTS idx_model_rates_key
    ON model_rates(model_key, rate_version DESC);

-- Seed the fallback (`*`) rate so accounting works out of the box. These are
-- deliberately conservative placeholder values, not a pricing decision: an
-- administrator overrides them by inserting a higher `rate_version`.
INSERT OR IGNORE INTO model_rates
    (model_key, rate_version, input_credits_per_1k, output_credits_per_1k, cached_input_credits_per_1k)
VALUES
    ('*', 1, 1000000, 3000000, 250000);

-- ---------------------------------------------------------------------------
-- inference_usage_records — the durable per-inference ledger.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inference_usage_records (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    -- Correlates every pass of one user turn (the same id used by
    -- `usage_reservations` / `usage_events`). Never a conversation id.
    request_id          TEXT    NOT NULL,
    user_id             INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    model_id            INTEGER REFERENCES models(id) ON DELETE SET NULL,
    provider            TEXT    NOT NULL,
    model_identifier    TEXT    NOT NULL,
    -- What the client asked for (`auto` or an explicit model) vs. what actually
    -- served the pass (`provider` + `model_identifier`). This is how an Auto-mode
    -- charge is attributed to the real model.
    requested_model     TEXT    NOT NULL,
    auto_routed         INTEGER NOT NULL DEFAULT 0,
    -- 1-based index of the inference pass within the turn.
    pass_index          INTEGER NOT NULL,
    -- primary | tool_follow_up | retry | ultra_verify | ultra_review |
    -- concluding | subagent
    pass_kind           TEXT    NOT NULL,
    input_tokens        INTEGER NOT NULL DEFAULT 0,
    cached_input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens       INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens    INTEGER NOT NULL DEFAULT 0,
    -- provider | estimated
    usage_source        TEXT    NOT NULL,
    -- Immutable rate snapshot used to price this pass.
    rate_version        INTEGER NOT NULL,
    input_rate          INTEGER NOT NULL,
    output_rate         INTEGER NOT NULL,
    cached_input_rate   INTEGER NOT NULL,
    -- Weighted charge in micro-credits (1 credit = 1_000_000).
    weighted_credits    INTEGER NOT NULL,
    created_at          INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_inference_usage_request
    ON inference_usage_records(request_id, pass_index);
CREATE INDEX IF NOT EXISTS idx_inference_usage_user
    ON inference_usage_records(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_inference_usage_model
    ON inference_usage_records(model_id, created_at DESC);
