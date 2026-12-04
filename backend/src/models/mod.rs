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
output_modalities, supports_streaming, supports_tools, is_default, sort_order, provider_metadata, \
endpoint_operations, manual_strength";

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
    /// Owner-set capability score (0..100), typically pasted from the provider's
    /// own model ranking. `None` means "not set" — Auto then relies on graded
    /// probes only. When set it overrides the probe-derived strength.
    pub manual_strength: Option<f64>,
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
    pub manual_strength: Option<f64>,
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
        manual_strength: r.manual_strength,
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
///
/// The administrator's DEFAULT model(s) are always accessible to every account:
/// a default is a platform-wide baseline, not a per-user grant. This keeps every
/// user working even when an admin adds/changes the default without backfilling
/// grants (the reported "users lost access to the default model" bug).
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
    if cnt > 0 {
        return Ok(true);
    }
    let is_default: i64 =
        sqlx::query_scalar("SELECT COALESCE(is_default, 0) FROM models WHERE id = ?")
            .bind(model_id)
            .fetch_optional(db)
            .await
            .map_err(|_| ApiError::internal())?
            .unwrap_or(0);
    Ok(is_default != 0)
}

/// List the models a user may actually use, joined with their catalog row.
/// Ordered by admin-set `sort_order`, then provider/identifier.
///
/// Includes every granted model PLUS the administrator's default model(s), which
/// are always available to all accounts (see [`user_has_model`]).
pub async fn models_for_user(db: &SqlitePool, user_id: i64) -> Result<Vec<Model>, ApiError> {
    // Models the account may PICK DIRECTLY: the default model plus any model an
    // admin explicitly granted. The Auto-approved list is intentionally NOT here:
    // those models are reachable only via the Auto router (which the server
    // resolves without a per-user grant), so they never appear as directly
    // pickable options that would then fail on send.
    let rows = sqlx::query_as::<_, ModelRow>(&format!(
        "SELECT m.{MODEL_COLS}
             FROM models m
             WHERE m.enabled = 1
               AND (m.is_default = 1
                    OR EXISTS (SELECT 1 FROM user_model_access uma
                               WHERE uma.user_id = ? AND uma.model_id = m.id))
             ORDER BY m.sort_order, m.provider, m.model_identifier"
    ))
    .bind(user_id)
    .fetch_all(db)
    .await
    .map_err(|_| ApiError::internal())?;
    Ok(rows.into_iter().map(map_row).collect())
}

/// The administrator-approved set of models Auto mode may pick from, in
/// PRIORITY order (priority 1 is picked first). The administrator arranges the
/// list in the Auto tab; this ordering determines which model is chosen when
/// several are eligible.
///
/// An empty set means "no restriction": every granted, enabled model is eligible,
/// which preserves the previous behaviour. A non-empty set restricts Auto to
/// exactly those models (still intersected with what the user is granted).
pub async fn auto_model_ids(db: &SqlitePool) -> Result<Vec<i64>, ApiError> {
    let ids: Vec<i64> =
        sqlx::query_scalar("SELECT model_id FROM auto_models ORDER BY priority ASC, model_id ASC")
            .fetch_all(db)
            .await
            .map_err(|_| ApiError::internal())?;
    Ok(ids)
}

/// Replace the administrator-approved Auto model set. The list order IS the
/// pick priority: the first entry is Auto's first choice, the second entry its
/// failover, and so on.
pub async fn set_auto_model_ids(db: &SqlitePool, ids: &[i64]) -> Result<(), ApiError> {
    let mut tx = db.begin().await.map_err(|_| ApiError::internal())?;
    sqlx::query("DELETE FROM auto_models")
        .execute(&mut *tx)
        .await
        .map_err(|_| ApiError::internal())?;
    for (i, id) in ids.iter().enumerate() {
        sqlx::query("INSERT INTO auto_models (model_id, priority) VALUES (?, ?)")
            .bind(id)
            .bind((i + 1) as i64)
            .execute(&mut *tx)
            .await
            .map_err(|_| ApiError::internal())?;
    }
    tx.commit().await.map_err(|_| ApiError::internal())?;
    Ok(())
}

/// The user-facing name for a model: its display name, never the internal
/// `provider/identifier`. Used everywhere the frontend or the model itself could
/// otherwise see a provider token.
pub fn user_facing_name(m: &Model) -> String {
    m.display_name.clone()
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

/// All ENABLED models in the catalog (for the background benchmarker, which
/// probes every model the operator has turned on, independent of per-user grants).
pub async fn enabled_models(db: &SqlitePool) -> Result<Vec<Model>, ApiError> {
    let rows = sqlx::query_as::<_, ModelRow>(&format!(
        "SELECT {MODEL_COLS} FROM models WHERE enabled = 1 ORDER BY sort_order, provider, model_identifier"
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
    // When true, the turn was routed by Auto: the server already picked the best
    // available model, so the per-user grant check is skipped (Auto works for
    // every account with no manual grants). Storage/usage is still attributed to
    // the account.
    auto_routed: bool,
) -> Result<(Model, ProviderBox), ApiError> {
    let (provider, identifier) = model
        .split_once('/')
        .ok_or_else(|| ApiError::bad_request("model must be in the form provider/identifier"))?;

    let m = find_model(db, provider, identifier)
        .await?
        .filter(|m| m.enabled)
        .ok_or_else(|| ApiError::bad_request("unknown or disabled model"))?;

    // Auto routing needs no per-user grant: the server chose this model for the
    // account. Only a DIRECTLY-PICKED model (manual selection) requires an
    // explicit grant. `logfare/auto` itself is always allowed too.
    let is_auto = provider == "logfare" && identifier == "auto";
    if !is_auto && !auto_routed && !user_has_model(db, user_id, m.id).await? {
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
///   * a bare user-facing name (e.g. `auto`) → matched by display_name across
///     the user's granted, enabled models;
///   * a bare model identifier (e.g. `llama-3.3-70b`) → matched by
///     model_identifier across the user's granted, enabled models;
///   * an explicit internal `provider/identifier` → resolved directly (still
///     access- and enable-checked). The frontend never sends this form.
///
/// Bare matching runs FIRST, because upstream model identifiers routinely
/// contain slashes themselves (`openai/gpt-oss-120b` created on a Groq
/// endpoint). Splitting such a string at the first `/` would route to a
/// non-existent provider — so a whole-string match against the catalog always
/// wins over the internal-form heuristic.
pub async fn resolve_user_model(
    db: &SqlitePool,
    user_id: i64,
    user_model: &str,
) -> Result<(String, Model), ApiError> {
    let trimmed = user_model.trim();
    if trimmed.is_empty() {
        return Err(ApiError::bad_request("a model is required"));
    }

    // Bare user-facing name or bare identifier. Prefer display_name: it is what
    // the frontend selector actually sends. Whole-string matches are checked
    // BEFORE any `provider/identifier` parsing so identifiers that themselves
    // contain slashes are never misparsed.
    let rows = models_for_user(db, user_id).await?;
    if let Some(m) = rows
        .iter()
        .find(|m| m.display_name == trimmed || m.model_identifier == trimmed)
    {
        let m = m.clone();
        return Ok((format!("{}/{}", m.provider, m.model_identifier), m));
    }
    if trimmed == "auto" {
        if let Some(m) = find_model(db, "logfare", "auto")
            .await?
            .filter(|m| m.enabled)
        {
            return Ok(("logfare/auto".to_string(), m));
        }
    }

    // Explicit internal form: only valid if it resolves to a real, enabled
    // model this user is granted. (Defensive: the frontend shouldn't send it.)
    // `split_once` keeps any further slashes in the identifier, so an upstream
    // id like `openai/gpt-oss-120b` on endpoint `groq` resolves correctly.
    if let Some((provider, identifier)) = trimmed.split_once('/') {
        let m = find_model(db, provider, identifier)
            .await?
            .filter(|m| m.enabled)
            .ok_or_else(|| ApiError::bad_request("unknown or disabled model"))?;
        let is_auto = provider == "logfare" && identifier == "auto";
        if !is_auto && !user_has_model(db, user_id, m.id).await? {
            return Err(ApiError::forbidden("you do not have access to that model"));
        }
        return Ok((format!("{provider}/{identifier}"), m));
    }

    Err(ApiError::bad_request(format!(
        "unknown model '{user_model}'"
    )))
}

/// The user-facing id the frontend sends back for a model.
///
/// This is the model's display name, never `provider/identifier`. The canonical
/// Auto model keeps the bare name `auto` so the router is always selectable.
pub fn user_model_id(m: &Model) -> String {
    if m.provider == "logfare" && m.model_identifier == "auto" {
        "auto".to_string()
    } else {
        m.display_name.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The administrator's DEFAULT model is always accessible to every account,
    /// even without an explicit per-user grant. This is the "users lost access to
    /// the default model" regression.
    #[tokio::test]
    async fn default_model_is_available_without_an_explicit_grant() {
        let db = crate::database::init("sqlite::memory:").await.unwrap();
        crate::database::run_migrations(&db).await.unwrap();
        let uid = sqlx::query_scalar::<_, i64>(
            "INSERT INTO users (email, password_hash) VALUES ('def@sing.ai','x') RETURNING id",
        )
        .fetch_one(&db)
        .await
        .unwrap();

        // A chat model marked as the admin default, with NO user_model_access row.
        sqlx::query(
            "INSERT INTO models (provider, model_identifier, display_name, enabled, capabilities,
                endpoint_operation, endpoint_operations, input_modalities, output_modalities,
                supports_streaming, supports_tools, is_default, sort_order, created_at, updated_at)
             VALUES ('logfare','default-chat','Default Chat',1,'chat','chat','[\"chat\"]','[\"text\"]','[\"text\"]',1,1,1,1,0,0)",
        )
        .execute(&db)
        .await
        .unwrap();
        let mid: i64 =
            sqlx::query_scalar("SELECT id FROM models WHERE model_identifier = 'default-chat'")
                .fetch_one(&db)
                .await
                .unwrap();

        assert!(
            user_has_model(&db, uid, mid).await.unwrap(),
            "the admin default model must be accessible without a grant"
        );
        let listed = models_for_user(&db, uid).await.unwrap();
        assert!(
            listed.iter().any(|m| m.id == mid),
            "the admin default model must appear in the user's model list"
        );
    }

    /// A model whose UPSTREAM identifier contains slashes (e.g. `openai/gpt-oss`
    /// created on a Groq endpoint) must resolve by its display name and bare
    /// identifier — and never be misparsed as provider `openai` / id `gptoss`.
    #[tokio::test]
    async fn slashed_model_identifier_resolves_whole_not_by_first_slash() {
        let db = crate::database::init("sqlite::memory:").await.unwrap();
        crate::database::run_migrations(&db).await.unwrap();
        let uid = sqlx::query_scalar::<_, i64>(
            "INSERT INTO users (email, password_hash) VALUES ('slash@sing.ai','x') RETURNING id",
        )
        .fetch_one(&db)
        .await
        .unwrap();
        // The model lives on the 'groq' endpoint; its upstream id is 'openai/gptoss'.
        sqlx::query(
            "INSERT INTO models (provider, model_identifier, display_name, enabled, capabilities,
                endpoint_operation, endpoint_operations, input_modalities, output_modalities,
                supports_streaming, supports_tools, is_default, sort_order, created_at, updated_at)
             VALUES ('groq','openai/gptoss','GPT-OSS',1,'chat','chat','[\"chat\"]','[\"text\"]','[\"text\"]',1,1,1,1,0,0)",
        )
        .execute(&db)
        .await
        .unwrap();

        // Resolved via the display name (what the frontend selector sends).
        let (internal, m) = resolve_user_model(&db, uid, "GPT-OSS").await.unwrap();
        assert_eq!(internal, "groq/openai/gptoss");
        assert_eq!(m.provider, "groq");

        // Also resolvable via the bare (slashed) identifier as a WHOLE string.
        let (internal, m) = resolve_user_model(&db, uid, "openai/gptoss").await.unwrap();
        assert_eq!(internal, "groq/openai/gptoss");
        assert_eq!(m.provider, "groq");

        // ...and via its full internal ref.
        let (internal, _) = resolve_user_model(&db, uid, "groq/openai/gptoss")
            .await
            .unwrap();
        assert_eq!(internal, "groq/openai/gptoss");
    }

    /// A non-default model still requires an explicit grant.
    #[tokio::test]
    async fn non_default_model_still_requires_a_grant() {
        let db = crate::database::init("sqlite::memory:").await.unwrap();
        crate::database::run_migrations(&db).await.unwrap();
        let uid = sqlx::query_scalar::<_, i64>(
            "INSERT INTO users (email, password_hash) VALUES ('nogrant@sing.ai','x') RETURNING id",
        )
        .fetch_one(&db)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO models (provider, model_identifier, display_name, enabled, capabilities,
                endpoint_operation, endpoint_operations, input_modalities, output_modalities,
                supports_streaming, supports_tools, is_default, sort_order, created_at, updated_at)
             VALUES ('logfare','extra-chat','Extra Chat',1,'chat','chat','[\"chat\"]','[\"text\"]','[\"text\"]',1,1,0,2,0,0)",
        )
        .execute(&db)
        .await
        .unwrap();
        let mid: i64 =
            sqlx::query_scalar("SELECT id FROM models WHERE model_identifier = 'extra-chat'")
                .fetch_one(&db)
                .await
                .unwrap();
        assert!(!user_has_model(&db, uid, mid).await.unwrap());
        assert!(!models_for_user(&db, uid)
            .await
            .unwrap()
            .iter()
            .any(|m| m.id == mid));
    }
}
