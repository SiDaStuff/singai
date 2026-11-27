-- 0023_auto_models_priority.sql
-- Additive migration.
--
-- Adds `auto_models.priority`: the administrator arranges the approved Auto
-- model list in the Auto tab, and this integer encodes the pick priority
-- (1 = picked first; 2 is the first failover; and so on).
--
-- Existing rows are backfilled from their model_id order, which exactly matches
-- the previous always-deterministic order (`ORDER BY model_id`), so the upgrade
-- changes no routing decision until the administrator re-saves the list.

PRAGMA user_version = 23;

ALTER TABLE auto_models ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;

-- Backfill: keep the historical ordering semantics for pre-existing entries.
UPDATE auto_models SET priority = model_id;
