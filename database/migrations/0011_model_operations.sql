-- 0011_model_operations.sql
-- Additive migration.
--
-- Lets a single model support MULTIPLE operations (e.g. chat completions AND
-- image generation). Adds an `endpoint_operations` JSON array column; the
-- existing `endpoint_operation` stays as the primary/display operation for
-- backward compatibility. Tools that need a specific capability now look it up
-- in the array.

PRAGMA user_version = 11;

ALTER TABLE models ADD COLUMN endpoint_operations TEXT;

-- Backfill the array from the current single endpoint_operation.
UPDATE models SET endpoint_operations = '["' || endpoint_operation || '"]'
WHERE endpoint_operations IS NULL;