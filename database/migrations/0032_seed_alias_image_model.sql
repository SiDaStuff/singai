-- 0032_seed_alias_image_model.sql
-- Add the provider's second supported image model to the catalog. Keep it
-- ungranted: image-only models require an explicit admin grant per account.

PRAGMA user_version = 32;

INSERT OR IGNORE INTO models (
    provider, model_identifier, display_name, enabled, capabilities,
    endpoint_operation, input_modalities, output_modalities,
    supports_streaming, supports_tools, is_default, sort_order,
    endpoint_operations
) VALUES (
    'logfare', 'alias-image', 'alias-image', 1, '["image"]',
    'image_generation', '["text"]', '["image"]',
    0, 0, 0, 51, '["text_to_image","image_to_image","image_generation"]'
);
