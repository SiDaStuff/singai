-- 0012_image_operations_and_verification.sql
-- Additive migration.
--
-- Part 2/3 of the media milestone: represent flux-2-dev's ACTUAL capabilities
-- precisely so capability-aware routing works (a model that generates images does
-- not automatically edit or produce variations; each is a distinct operation).
-- flux-2-dev on Logfare supports text-to-image, image-to-image (edits) and image
-- variations — encoded below. Also seeds admin-visible rows for the new tools
-- (generate_image_variation, inspect_image) so they appear for configuration.
PRAGMA user_version = 12;

-- Backfill flux-2-dev's operation list (idempotent): overwrite whatever the
-- head-op backfill (0011) set, since flux-2-dev genuinely supports all three.
UPDATE models
SET endpoint_operations = '["text_to_image","image_to_image","image_generation","image_variation"]'
WHERE provider = 'logfare' AND model_identifier = 'flux-2-dev';

-- Seed admin-visible rows for the new image tools (enabled for everyone).
INSERT OR IGNORE INTO tools (tool_id, display_name, description, enabled, default_enabled_for_user, max_calls_per_turn, timeout_seconds)
VALUES
    ('generate_image_variation', 'Image variation', 'Create variations of an attached image with an image-variation model.', 1, 1, 3, 180),
    ('inspect_image', 'Inspect image', 'Visually verify an attached image with a vision-capable model.', 1, 1, 3, 120);

-- Keep image_edit listed too (it may predate the seed list on fresh DBs).
INSERT OR IGNORE INTO tools (tool_id, display_name, description, enabled, default_enabled_for_user, max_calls_per_turn, timeout_seconds)
VALUES ('image_edit', 'Edit image', 'Edit an attached image in place with an image-editing model.', 1, 1, 3, 180);

-- Default vision model knob (admins may point it at any vision-capable model).
INSERT OR IGNORE INTO app_config (key, value)
VALUES ('vision_model', 'logfare/flux-2-dev');