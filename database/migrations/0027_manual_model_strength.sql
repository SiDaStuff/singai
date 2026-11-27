-- 0027_manual_model_strength.sql
-- Additive migration.
--
-- Auto mode ranks models with measured signals (graded probes + real turns) AND
-- a per-model strength score the owner sets by hand. The manual score is the
-- "how good is this model" number copied from the provider's own ranking
-- (e.g. OpenRouter), which no short probe can discover on its own.
--
--   * NULL  → no manual override; strength comes only from graded probes.
--   * 0..100 → the manual score wins over the graded strength and is trusted
--              immediately (it needs no samples to be credible).
--
-- Reliability and speed are never set by hand: they are measured from real
-- traffic and probes, so the manual number only answers "how capable".
--
-- Also re-documents the probe cadence: the scheduler now sends ONE probe per
-- model every 10 minutes (rotating through the probe set) instead of a full
-- six-probe sweep every few hours.

PRAGMA user_version = 27;

ALTER TABLE models ADD COLUMN manual_strength REAL; -- 0..100, NULL = not set
