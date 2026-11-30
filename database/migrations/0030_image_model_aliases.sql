-- 0030_image_model_aliases.sql
-- Additive migration. Corrects the image-generation model identifiers to the
-- names the provider actually serves.
--
-- The provider exposes two image models, both of which answer BOTH generation
-- (`/v1/images/generations`) and editing (`/v1/images/edits`):
--   * `alias-image`  (this service Image-2.1)
--   * `other-flow2`  (Black Forest Labs FLUX.2-dev)
--
-- The catalog was seeded with `flux-2-dev`, which the provider does NOT serve,
-- so image requests returned HTTP 404 ("image provider error"). Rename the row
-- to `other-flow2` (the FLUX successor) and point the default override at it.
-- Operators can still switch models in Admin → Models / Auto settings.

PRAGMA user_version = 30;

-- Rename the existing image model identifier + display name. Guarded so it only
-- touches the stale seed row (never an operator-created row with the same
-- identifier) and is a no-op if already renamed.
UPDATE models
SET model_identifier = 'other-flow2',
    display_name = 'other-flow2',
    updated_at = unixepoch()
WHERE provider = 'logfare'
  AND model_identifier = 'flux-2-dev';

-- The default image-model override must match the renamed identifier.
UPDATE app_config
SET value = 'logfare/other-flow2'
WHERE key IN ('image_generation_model', 'image_editing_model')
  AND value = 'logfare/flux-2-dev';
