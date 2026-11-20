//! Model catalog + per-user model access, plus the runtime model-authorization
//! guard and provider resolution.
//!
//! The catalog stores many capability fields; regular users only ever see the
//! user-facing name (display_name / full_id), never the internal provider token.

use sqlx::SqlitePool;

use crate::errors::ApiError;
use crate::providers::{ProviderBox, ProviderRegistry};

/// The `models` projection columns used by all catalog queries. Keep in sync
/// with [`model_row`].
pub const MODEL_COLS: &str = "id, provider, model_identifier, display_name, enabled, \
capabilities, context_window, max_output_tokens, endpoint_operation, input_modalities, \
output_modalities, supports_streaming, supports_tools, is_default, sort_order, provider_metadata, endpoint_operations";

/// A catalog row.
#[derive(Debug, Clone, serde::Serialize)]
pub struct Model {
    pub id: i64,
    pub provider: String,
    pub model_identifier: String,
    pub display_name: String,
    pub enabled: bool,
    pub capabilities: String,
    // Dynamic catalog fields (nullable where "unknown").
    pub context_window: Option<i64>,
    pub max_output_tokens: Option<i64>,
    pub endpoint_operation: String,
    pub input_modalities: String,
    pub output_modalities: String,
    pub supports_streaming: bool,
    pub supports_tools: bool,
    pub is_default: bool,
    pub sort_order: i64,
    pub provider_metadata: Option<String>,
    /// JSON array of operations this model supports (e.g. `["chat","image_generation"]`).
    /// Backward-compatible superset of `endpoint_operation` (which is the head op).
    pub endpoint_operations: String,
}

impl Model {
    /// Whether this model's `endpoint_operations` array (or its head operation)
    /// includes the given operation name — the authoritative capability gate for
    /// tool routing (text_to_image, image_to_image / image_editing,
    /// image_variation, vision/image_understanding).
    pub fn supports_operation(&self, op: &str) -> bool {
        if self.endpoint_operations.trim().is_empty() {
            return self.endpoint_operation == op;
        }
        serde_json::from_str::<Vec<String>>(&self.endpoint_operations)
            .map(|ops| ops.iter().any(|x| x == op))
            .unwrap_or_else(|_| self.endpoint_operation == op)
    }

    /// Whether this model can accept image input (vision / image understanding),
    /// independent of whether it can *generate* or *edit* images.
    pub fn accepts_image_input(&self) -> bool {
        self.supports_operation("vision")
            || self.supports_operation("image_understanding")
            || self.supports_operation("image_to_text")
            || serde_json::from_str::<Vec<String>>(&self.input_modalities)
                .map(|m| m.iter().any(|x| x == "image"))
                .unwrap_or(false)
    }

    /// Whether this model can generate images from text.
    pub fn can_generate_images(&self) -> bool {
        self.supports_operation("text_to_image") || self.supports_operation("image_generation")
    }

    /// Whether this model can genuinely edit an existing image (image-to-image).
    pub fn can_edit_images(&self) -> bool {
        self.supports_operation("image_to_image")
            || self.supports_operation("image_editing")
            || self.supports_operation("image_edit")
    }

    /// Whether this model can produce reference-based variations of an image.
    pub fn can_generate_variations(&self) -> bool {
        self.supports_operation("image_variation") || self.supports_operation("image_variations")
    }
}

/// A catalog row, decoded via sqlx `FromRow` (tuple FromRow caps at 16 fields, so
/// this is a struct — a model can declare many endpoint_operations).
#[derive(Debug, Clone, sqlx::FromRow)]
pub(crate) struct ModelRow {
    pub id: i64,
    pub provider: String,
    pub model_identifier: String,
    pub display_name: String,
    pub enabled: i64,
    pub capabilities: String,
    pub context_window: Option<i64>,
    pub max_output_tokens: Option<i64>,
    pub endpoint_operation: String,
    pub input_modalities: String,
    pub output_modalities: String,
    pub supports_streaming: i64,
    pub supports_tools: i64,
    pub is_default: i64,
    pub sort_order: i64,
    pub provider_metadata: Option<String>,
    pub endpoint_operations: String,
}

pub(crate) fn map_row(r: ModelRow) -> Model {
    Model {
        id: r.id,
        provider: r.provider,
        model_identifier: r.model_identifier,
        display_name: r.display_name,
        enabled: r.enabled != 0,
        capabilities: r.capabilities,
        context_window: r.context_window,
        max_output_tokens: r.max_output_tokens,
        endpoint_operation: r.endpoint_operation,
        input_modalities: r.input_modalities,
        output_modalities: r.output_modalities,
        supports_streaming: r.supports_streaming != 0,
        supports_tools: r.supports_tools != 0,
        is_default: r.is_default != 0,
        sort_order: r.sort_order,
        provider_metadata: r.provider_metadata,
        endpoint_operations: r.endpoint_operations,
    }
}

/// Fetch a model by id (any enabled/disabled state). Used by admin & internals.
pub async fn model_by_id(db: &SqlitePool, id: i64) -> Result<Option<Model>, ApiError> {
    let row =
        sqlx::query_as::<_, ModelRow>(&format!("SELECT {MODEL_COLS} FROM models WHERE id = ?"))
            .bind(id)
            .fetch_optional(db)
            .await
            .map_err(|_| ApiError::internal())?;
    Ok(row.map(map_row))
}

/// Resolve a `provider/identifier` string against the model catalog and return
/// the row if the model exists and is enabled.
pub async fn find_model(
    db: &SqlitePool,
    provider: &str,
    identifier: &str,
) -> Result<Option<Model>, ApiError> {
    let row = sqlx::query_as::<_, ModelRow>(&format!(
        "SELECT {MODEL_COLS} FROM models WHERE provider = ? AND model_identifier = ?"
    ))
    .bind(provider)
    .bind(identifier)
    .fetch_optional(db)
    .await
    .map_err(|_| ApiError::internal())?;
    Ok(row.map(map_row))
}

/// Check whether a user has been granted access to a model id.
pub async fn user_has_model(
    db: &SqlitePool,
    user_id: i64,
    model_id: i64,
) -> Result<bool, ApiError> {
    let cnt: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM user_model_access WHERE user_id = ? AND model_id = ?",
    )
    .bind(user_id)
    .bind(model_id)
    .fetch_one(db)
    .await
    .map_err(|_| ApiError::internal())?;
    Ok(cnt > 0)
}

/// List the models a user may actually use, joined with their catalog row.
/// Ordered by admin-set `sort_order`, then provider/identifier.
pub async fn models_for_user(db: &SqlitePool, user_id: i64) -> Result<Vec<Model>, ApiError> {
    let rows = sqlx::query_as::<_, ModelRow>(&format!(
        "SELECT m.{MODEL_COLS}
             FROM user_model_access uma
             JOIN models m ON m.id = uma.model_id
             WHERE uma.user_id = ? AND m.enabled = 1
             ORDER BY m.sort_order, m.provider, m.model_identifier"
    ))
    .bind(user_id)
    .fetch_all(db)
    .await
    .map_err(|_| ApiError::internal())?;
    Ok(rows.into_iter().map(map_row).collect())
}

/// List the full catalog (all states) for administrators.
pub async fn all_models(db: &SqlitePool) -> Result<Vec<Model>, ApiError> {
    let rows = sqlx::query_as::<_, ModelRow>(&format!(
        "SELECT {MODEL_COLS} FROM models ORDER BY sort_order, provider, model_identifier"
    ))
    .fetch_all(db)
    .await
    .map_err(|_| ApiError::internal())?;
    Ok(rows.into_iter().map(map_row).collect())
}

/// Validate that `model` (as `provider/identifier`) is (a) granted to the user
/// and (b) resolvable to a registered, usable provider. Returns the provider box.
///
/// This is the single enforcement point that the normal-user chat routes use, so
/// a user cannot reach a model they haven't been granted.
pub async fn authorize_and_resolve_provider(
    db: &SqlitePool,
    registry: &ProviderRegistry,
    user_id: i64,
    model: &str,
) -> Result<(Model, ProviderBox), ApiError> {
    let (provider, identifier) = model
        .split_once('/')
        .ok_or_else(|| ApiError::bad_request("model must be in the form provider/identifier"))?;

    let m = find_model(db, provider, identifier)
        .await?
        .filter(|m| m.enabled)
        .ok_or_else(|| ApiError::bad_request("unknown or disabled model"))?;

    if !user_has_model(db, user_id, m.id).await? {
        return Err(ApiError::forbidden("you do not have access to that model"));
    }

    let provider_box = registry
        .get(provider)
        .cloned()
        .ok_or_else(|| ApiError::bad_request("provider is not available"))?;

    // Availability gate: refuse disabled/unconfigured providers.
    let avail = provider_box.availability();
    use crate::providers::traits::ProviderStatus;
    if avail.status != ProviderStatus::Configured {
        return Err(ApiError::forbidden(avail.message));
    }

    Ok((m, provider_box))
}

/// Resolve a **user-facing** model name to the internal provider/identifier that
/// the chat generator uses.
///
/// The frontend is deliberately never shown the internal provider token (e.g.
/// the Logfare `logfare/auto` becomes the bare user-facing name `auto`). The
/// frontend sends back only the user-facing name; this function maps it back to
/// the internal `provider/identifier` and enforces the user's access to it.
///
/// Accepted inputs:
///   * a bare user-facing name (e.g. `auto`) → matched by display_name/identifier
///     across the user's granted, enabled models;
///   * an explicit internal `provider/identifier` → resolved directly (still
///     access- and enable-checked). The frontend never sends this form.
pub async fn resolve_user_model(
    db: &SqlitePool,
    user_id: i64,
    user_model: &str,
) -> Result<(String, Model), ApiError> {
    let trimmed = user_model.trim();
    if trimmed.is_empty() {
        return Err(ApiError::bad_request("a model is required"));
    }

    if let Some((provider, identifier)) = trimmed.split_once('/') {
        // Explicit internal form: only valid if it resolves to a real, enabled
        // model this user is granted. (Defensive: the frontend shouldn't send it.)
        let m = find_model(db, provider, identifier)
            .await?
            .filter(|m| m.enabled)
            .ok_or_else(|| ApiError::bad_request("unknown or disabled model"))?;
        let has = user_has_model(db, user_id, m.id).await?;
        if !has {
            return Err(ApiError::forbidden("you do not have access to that model"));
        }
        return Ok((format!("{provider}/{identifier}"), m));
    }

    // Bare user-facing name. Prefer a model whose display_name equals it among
    // the user's granted, enabled models.
    let rows = models_for_user(db, user_id).await?;
    let m = rows
        .into_iter()
        .find(|m| m.display_name == trimmed || m.model_identifier == trimmed)
        .ok_or_else(|| ApiError::bad_request(format!("unknown model '{user_model}'")))?;

    Ok((format!("{}/{}", m.provider, m.model_identifier), m))
}
