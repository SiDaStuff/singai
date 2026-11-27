-- 0022_endpoint_operation_paths.sql
-- Additive migration.
--
-- 1) Per-operation endpoint paths. An endpoint is no longer assumed to expose
--    `/chat/completions`, `/images/generations`, `/images/edits` and
--    `/images/variations` at fixed locations. `operation_paths` is a JSON object
--    mapping an operation name to the path used for it, e.g.
--      {"chat":"/chat/completions","text_to_image":"/images/generations"}
--    A NULL/empty value means "use the built-in defaults", so existing rows keep
--    working unchanged.
--
-- 2) Re-assert that the retired per-user output cap is unlimited (-1). The cap is
--    no longer enforced anywhere; this keeps older rows consistent.
PRAGMA user_version = 22;

ALTER TABLE provider_connections ADD COLUMN operation_paths TEXT;

UPDATE user_limits SET max_output_tokens = -1 WHERE max_output_tokens != -1;
