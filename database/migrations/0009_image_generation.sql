-- 0009_image_generation.sql
-- Additive migration.
--
-- Adds a Logfare image-generation model (`flux-2-dev`) to the catalog, grants it
-- to all users, and enables the `generate_image` tool. Generated images are held
-- in memory only (never persisted by Sing AI).
--
-- COST NOTE: flux-2-dev generations call the Logfare images/generations endpoint
-- with the owner's API key and consume credits. Enabling this makes image
-- generation available to all users; disable the model (`models.enabled=0`) or
-- the tool (`tools.enabled=0`) if you don't want that.

PRAGMA user_version = 9;

-- Catalog entry for image generation (endpoint_operation = image_generation).
INSERT OR IGNORE INTO models (
    provider, model_identifier, display_name, enabled, capabilities,
    endpoint_operation, input_modalities, output_modalities,
    supports_streaming, supports_tools, is_default, sort_order
) VALUES (
    'logfare', 'flux-2-dev', 'flux-2-dev', 1, '["image"]',
    'image_generation', '["text"]', '["image"]', 0, 0, 0, 50
);

-- Grant the new image model to all existing users so the tool can be used.
INSERT OR IGNORE INTO user_model_access (user_id, model_id)
SELECT u.id, m.id
FROM users u
JOIN models m ON m.provider = 'logfare' AND m.model_identifier = 'flux-2-dev';

-- Enable the image-generation/editing tools and configure the default image model.
UPDATE tools SET enabled = 1, updated_at = unixepoch()
WHERE tool_id IN ('generate_image', 'image_edit');

-- Remember the default image model in config so the tool knows which model id to
-- send. (Stored via app_config for operator visibility.)
INSERT OR IGNORE INTO app_config (key, value)
VALUES ('image_generation_model', 'logfare/flux-2-dev');