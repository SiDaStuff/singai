-- 0013_model_context_windows.sql
-- Additive migration.
--
-- The model-aware context budgeting feature reads `models.context_window`. It was
-- never backfilled, so every model reported an UNKNOWN window and automatic
-- compaction could never fire (utilization was null and the app skipped it).
-- This backfills conservative, documented context windows for the known catalog
-- entries so budgeting and compaction actually work. Adjust for your real models.
--
-- These are approximate capacities (tokens). They are NOT exact tokenizer counts;
-- the UI already labels usage as approximate.
PRAGMA user_version = 13;

-- logfare/auto — the documented default chat model (conservative 32k to remain
-- safely under common limits and keep compaction observable).
UPDATE models
SET context_window = 32768
WHERE provider = 'logfare' AND model_identifier = 'auto'
  AND (context_window IS NULL OR context_window = 0);

-- mock/auto — dev default (also 32k).
UPDATE models
SET context_window = 32768
WHERE provider = 'mock' AND model_identifier = 'auto'
  AND (context_window IS NULL OR context_window = 0);

-- flux-2-dev — image model (large enough for prompts + outputs).
UPDATE models
SET context_window = 40960
WHERE provider = 'logfare' AND model_identifier = 'flux-2-dev'
  AND (context_window IS NULL OR context_window = 0);

-- Any remaining model that still has an unknown window gets a safe conservative
-- default (do not let an unspecified window silently disable budgeting).
UPDATE models
SET context_window = 8192
WHERE context_window IS NULL OR context_window = 0;