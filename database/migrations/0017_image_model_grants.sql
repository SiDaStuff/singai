-- 0017_image_model_grants.sql
-- Additive migration.
--
-- Image generation / editing / variation models must not be granted to users
-- automatically. They are tools, not chat models: an administrator grants them
-- explicitly per user (Admin -> Users -> model access).
--
-- This migration revokes existing grants for models that are image-only (their
-- `endpoint_operations` contains no `chat`). Chat models that also accept image
-- input are left untouched, so vision chat keeps working.
--
-- `user_model_access` does not record whether a grant was made by an admin or by
-- the old automatic backfill, so this is the narrowest safe cleanup: only
-- image-only models are affected, and an admin can re-grant any of them.

PRAGMA user_version = 17;

DELETE FROM user_model_access
WHERE model_id IN (
    SELECT id FROM models
    WHERE COALESCE(endpoint_operations, '') NOT LIKE '%"chat"%'
      AND (
          endpoint_operation IN ('image_generation', 'image_editing', 'image_variation')
          OR COALESCE(endpoint_operations, '') LIKE '%"text_to_image"%'
          OR COALESCE(endpoint_operations, '') LIKE '%"image_to_image"%'
          OR COALESCE(endpoint_operations, '') LIKE '%"image_variation"%'
      )
);
