-- 0044_auto_router_strength_led.sql
--
-- Recalibrates the stored Auto-router config to the strength-led defaults.
--
-- A stored `auto_router_config` row takes precedence over the code defaults, so
-- an earlier admin-UI save pinned this install to `effort_profile: "strong"`
-- with a 90/5/20 weight set. That made Auto pick a strength-15 model over a
-- strength-38 model that was nearly as fast. The shipped defaults are now
-- strength-led (`auto`, 500/25/15, preference layer capped at 25), so existing
-- installs need the stored row rewritten to match.
--
-- Only the fields the recalibration owns are reset; every other admin choice
-- (approved Auto model list, min samples, text fallback for images, candidate
-- count, fallback model, per-effort overrides, ...) is left untouched.
--
-- If the row is absent, nothing happens and the code defaults already apply.

PRAGMA user_version = 44;

UPDATE app_config
SET value = json_set(
        value,
        '$.effort_profile', 'auto',
        '$.strength_weight', 500,
        '$.speed_weight', 25,
        '$.reliability_weight', 15,
        '$.secondary_bonus_cap', 25
    ),
    updated_at = unixepoch()
WHERE key = 'auto_router_config'
  AND json_valid(value);
