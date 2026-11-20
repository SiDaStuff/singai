//! Chat routes: conversations, messages, models, and the streaming chat endpoint.

use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use futures::Stream;
use serde::{Deserialize, Serialize};

use crate::chat::service::{ChatService, Conversation, Message};
use crate::chat::stream::{GenerateRequest, Generator};
use crate::errors::ApiError;
use crate::middleware::AuthUser;
use crate::models;
use crate::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/conversations",
            get(list_conversations).post(create_conversation),
        )
        .route(
            "/api/conversations/:id",
            get(get_conversation)
                .patch(rename_conversation)
                .delete(delete_conversation),
        )
        .route("/api/conversations/:id/messages", get(list_messages))
        .route("/api/conversations/:id/messages/:mid", patch(edit_message))
        .route("/api/models", get(list_user_models))
        .route("/api/limits", get(get_my_limits))
        .route("/api/chat/stream", post(stream_chat))
        .route("/api/chat/infer", post(infer_chat))
        // Local-data tool bridge result (Part 1): the browser posts back the result
        // of a client-side tool (personal memory / conversation search) for this
        // authenticated user's pending turn request.
        .route("/api/chat/tool-result", post(tool_result))
        // TEMPORARY migration export (Part 2): lets a user pull their legacy
        // server conversations once to import into local (IndexedDB) storage.
        // Not a cloud-sync feature — to be removed after local-first migration.
        .route("/api/chat/migrate/export", get(migrate_export))
}

// ---------------------------------------------------------------------------
// DTOs
// ---------------------------------------------------------------------------
#[derive(Serialize)]
struct ConversationDto {
    id: i64,
    title: String,
    created_at: i64,
    updated_at: i64,
}

impl From<Conversation> for ConversationDto {
    fn from(c: Conversation) -> Self {
        ConversationDto {
            id: c.id,
            title: c.title,
            created_at: c.created_at,
            updated_at: c.updated_at,
        }
    }
}

#[derive(Serialize)]
struct MessageDto {
    id: i64,
    conversation_id: i64,
    role: String,
    content: String,
    model_id: Option<i64>,
    provider: Option<String>,
    input_tokens: Option<i64>,
    output_tokens: Option<i64>,
    created_at: i64,
}

impl From<Message> for MessageDto {
    fn from(m: Message) -> Self {
        MessageDto {
            id: m.id,
            conversation_id: m.conversation_id,
            role: m.role,
            content: m.content,
            model_id: m.model_id,
            provider: m.provider,
            input_tokens: m.input_tokens,
            output_tokens: m.output_tokens,
            created_at: m.created_at,
        }
    }
}

#[derive(Serialize)]
struct ModelDto {
    id: i64,
    /// User-facing display name. For Logfare this is `auto` (never `logfare/auto`).
    display_name: String,
    /// The name the frontend sends back in `/api/chat/stream`. For Logfare this
    /// is `auto`; the backend re-maps it to the internal `logfare/auto`.
    full_id: String,
    /// Input modalities the model accepts (`text`, `image`, …). Lets the composer
    /// decide whether to offer attachments. Missing/unknown → `["text"]`.
    #[serde(rename = "input_modalities")]
    input_modalities: Vec<&'static str>,
    /// Whether the model supports tool calling. Kept server-derived from the
    /// model catalog; the frontend uses this to gate tool activity.
    #[serde(rename = "supports_tools")]
    supports_tools: bool,
    /// Model context window (tokens), when known. Used by the frontend for
    /// context budgeting. Unknown/unspecified → None.
    #[serde(rename = "context_window")]
    context_window: Option<i64>,
    /// Maximum output tokens the model allows per response, when known.
    #[serde(rename = "max_output_tokens")]
    max_output_tokens: Option<i64>,
}

impl From<models::Model> for ModelDto {
    fn from(m: models::Model) -> Self {
        // The internal provider token is deliberately not exposed to the user
        // frontend. ONLY the canonical default `logfare/auto` shows as a bare
        // user-facing `auto`; every other model shows its real display name and a
        // resolvable `provider/identifier` id, so the selector lists distinct
        // models instead of collapsing everything to "auto".
        let (display_name, full_id) = if m.provider == "logfare" && m.model_identifier == "auto" {
            ("auto".to_string(), "auto".to_string())
        } else {
            (
                m.display_name,
                format!("{}/{}", m.provider, m.model_identifier),
            )
        };
        // Parse the stored JSON array of input modalities, defaulting to text-only
        // when unset or unparseable.
        let input_modalities: Vec<&'static str> =
            serde_json::from_str::<Vec<String>>(&m.input_modalities)
                .map(|v| {
                    v.iter()
                        .map(|s| match s.as_str() {
                            "text" => "text",
                            "image" => "image",
                            "video" => "video",
                            "audio" => "audio",
                            _ => "text",
                        })
                        .collect()
                })
                .unwrap_or_else(|_| vec!["text"]);
        ModelDto {
            id: m.id,
            display_name,
            full_id,
            supports_tools: m.supports_tools,
            input_modalities,
            context_window: m.context_window,
            max_output_tokens: m.max_output_tokens,
        }
    }
}

#[derive(Deserialize)]
struct RenameReq {
    title: String,
}

#[derive(Deserialize)]
struct StreamChatReq {
    conversation_id: Option<i64>,
    model: String,
    content: String,
    /// Ask the model to reason more ("think more") before answering (legacy).
    #[serde(default)]
    think_more: bool,
    /// Reasoning effort: "low" | "medium" | "high" | "ultra" (default medium).
    #[serde(default)]
    thinking_level: Option<String>,
    /// Optional media attachments from the composer (image/video PDFs etc.).
    /// The backend validates MIME + size independently of the client.
    #[serde(default)]
    attachments: Vec<AttachmentReq>,
}

#[derive(Deserialize)]
struct AttachmentReq {
    name: String,
    mime: String,
    size: u64,
    // The frontend historically sends camelCase `dataUrl`; accept both spellings
    // so uploads don't silently carry an empty payload.
    #[serde(default, alias = "dataUrl")]
    data_url: String,
}

/// Server-side media validation: allowlist MIME types and the configured per-file
/// cap. This runs regardless of what the client sent — the client checks are just
/// UI convenience. Returns an error message on the first violation.
fn validate_attachments(attachments: &[AttachmentReq], max_per_file: u64) -> Result<(), String> {
    // A broad allowlist of common image/text/document types. Binary containers
    // (PDF/DOCX/XLSX/…) are accepted for storage-in-memory + forwarding; the
    // file_analysis tool still only extracts text from text-based formats and
    // reports a clear message for binary ones it can't safely parse.
    //
    // Any `text/*` subtype is also accepted (code files report types like
    // `text/x-python`, `text/typescript`, `text/x-c++`), so a user can attach
    // source files without the client having to enumerate every language.
    const ALLOWED: &[&str] = &[
        // images
        "image/png",
        "image/jpeg",
        "image/webp",
        "image/gif",
        "image/heic",
        "image/heif",
        "image/avif",
        "image/svg+xml",
        // text / code
        "text/plain",
        "text/csv",
        "text/markdown",
        "text/html",
        "text/x-markdown",
        "application/json",
        "application/x-json",
        "application/xml",
        "text/xml",
        "text/javascript",
        "application/javascript",
        "text/x-python",
        "text/x-rust",
        "text/x-sh",
        "application/toml",
        "application/graphql",
        "application/manifest+json",
        // documents
        "application/pdf",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document", // docx
        "application/msword",                                                      // doc
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",       // xlsx
        "application/vnd.ms-excel",                                                // xls
        "application/vnd.openxmlformats-officedocument.presentationml.presentation", // pptx
        "application/vnd.ms-powerpoint",                                           // ppt
        "application/vnd.oasis.opendocument.text",                                 // odt
        "application/vnd.oasis.opendocument.spreadsheet",                          // ods
        // archives / misc
        "application/zip",
        "application/x-7z-compressed",
        "application/gzip",
        "audio/mpeg",
        "audio/wav",
        "audio/ogg",
        "video/mp4",
        "video/webm",
    ];
    for a in attachments {
        let mime = a.mime.to_ascii_lowercase();
        if !ALLOWED.contains(&mime.as_str()) && !mime.starts_with("text/") {
            return Err(format!(
                "Unsupported attachment type \"{}\"; allowed: images, text/code files, PDF, DOCX, XLSX, PPTX, ZIP, audio and MP4/WebM.",
                a.mime
            ));
        }
        if a.size == 0 || a.size > max_per_file {
            let limit_mb = max_per_file / (1024 * 1024);
            return Err(format!(
                "“{}” is too large to attach (limit {} MB). Try a smaller file.",
                a.name,
                limit_mb.max(1)
            ));
        }
        // The payload itself must actually be supplied (a data: URI), not a
        // claim of an attachment with no bytes behind it.
        if !a.data_url.starts_with("data:") {
            return Err(format!(
                "Attachment \"{}\" carries no usable payload.",
                a.name
            ));
        }
    }
    Ok(())
}

/// Decode validated `data:` URIs into raw bytes held in memory **only for the
/// current request turn**. Bytes are never persisted; they are dropped when the
/// `GenerateRequest` (and its stream) ends.
///
/// Enforces limits on the **actual decoded length** (not the client-supplied
/// `size`, which cannot be trusted):
///   * per-file count and per-file byte cap,
///   * a total across all files in one turn.
///
/// An oversized or many-file request is rejected before it allocates, keeping
/// memory bounded.
fn decode_attachments(
    attachments: &[AttachmentReq],
    max_per_file: u64,
    max_total: u64,
    max_files: usize,
) -> Result<Vec<crate::chat::stream::GenerateAttachment>, String> {
    use base64::Engine;
    if attachments.len() > max_files {
        return Err(format!(
            "too many attachments (max {max_files} per message)"
        ));
    }
    let mut out = Vec::with_capacity(attachments.len());
    let mut total: u64 = 0;
    for a in attachments {
        let (_, b64) = a.data_url.split_once(";base64,").unwrap_or(("", ""));
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|_| format!("attachment \"{}\" has corrupt payload", a.name))?;
        let len = bytes.len() as u64;
        if len == 0 {
            return Err(format!("attachment \"{}\" is empty", a.name));
        }
        total = total
            .checked_add(len)
            .ok_or_else(|| "attachment payloads too large".to_string())?;
        if total > max_total {
            return Err(format!(
                "total attachment size exceeds the limit ({max_total} bytes)"
            ));
        }
        if len > max_per_file {
            return Err(format!(
                "attachment \"{}\" violates the per-file limit ({max_per_file} bytes)",
                a.name
            ));
        }
        out.push(crate::chat::stream::GenerateAttachment {
            name: a.name.clone(),
            mime: a.mime.clone(),
            bytes,
        });
    }
    Ok(out)
}

/// Map a user-facing thinking level to the provider reasoning effort to send.
///  * low/medium/high → passed through as the effort param.
///  * ultra → "high" effort PLUS the generator's self-check/refine loop.
fn thinking_effort(level: Option<&str>) -> Option<String> {
    Some(match level.unwrap_or("medium") {
        "low" => "low".to_string(),
        "high" => "high".to_string(),
        "ultra" => "ultra".to_string(),
        _ => "medium".to_string(),
    })
}

// ---------------------------------------------------------------------------
// SSE stream wrapper: signals a cancel channel when the stream ends or is
// dropped (the latter happens when the HTTP client disconnects / presses Stop),
// so the tool loop stops promptly instead of running out remaining passes.
// ---------------------------------------------------------------------------
struct CancelOnStreamEnd<S> {
    inner: Pin<Box<S>>,
    on_end: Arc<tokio::sync::watch::Sender<bool>>,
}

// The wrapper is always Unpin because the inner pinned box owns the stream.
impl<S> Unpin for CancelOnStreamEnd<S> {}

impl<S: Stream<Item = Result<Event, std::convert::Infallible>>> Stream for CancelOnStreamEnd<S> {
    type Item = S::Item;
    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        match self.inner.as_mut().poll_next(cx) {
            Poll::Ready(None) => {
                let _ = self.on_end.send(true);
                Poll::Ready(None)
            }
            other => other,
        }
    }
}

impl<S> Drop for CancelOnStreamEnd<S> {
    fn drop(&mut self) {
        // Client disconnected (or stream abandoned) → tell the loop to stop.
        let _ = self.on_end.send(true);
    }
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------
async fn list_conversations(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<Vec<ConversationDto>>, ApiError> {
    let svc = ChatService::new(state.db);
    let rows = svc.list_conversations(user.id).await?;
    Ok(Json(rows.into_iter().map(Into::into).collect()))
}

async fn create_conversation(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<ConversationDto>, ApiError> {
    let svc = ChatService::new(state.db);
    let conv = svc.create_conversation(user.id).await?;
    Ok(Json(conv.into()))
}

async fn get_conversation(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    AuthUser(user): AuthUser,
) -> Result<Json<ConversationDto>, ApiError> {
    let svc = ChatService::new(state.db);
    let conv = svc.get_conversation(user.id, id).await?;
    Ok(Json(conv.into()))
}

async fn rename_conversation(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    AuthUser(user): AuthUser,
    Json(body): Json<RenameReq>,
) -> Result<Json<ConversationDto>, ApiError> {
    let svc = ChatService::new(state.db);
    svc.rename_conversation(user.id, id, &body.title).await?;
    let conv = svc.get_conversation(user.id, id).await?;
    Ok(Json(conv.into()))
}

async fn delete_conversation(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    AuthUser(user): AuthUser,
) -> Result<StatusCode, ApiError> {
    let svc = ChatService::new(state.db);
    svc.delete_conversation(user.id, id).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn list_messages(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    AuthUser(user): AuthUser,
) -> Result<Json<Vec<MessageDto>>, ApiError> {
    let svc = ChatService::new(state.db);
    let rows = svc.list_messages(user.id, id).await?;
    Ok(Json(rows.into_iter().map(Into::into).collect()))
}

// ---------------------------------------------------------------------------
// Legacy-conversation migration export (TEMPORARY — Part 2)
// ---------------------------------------------------------------------------
#[derive(Serialize)]
struct MigrationMessageDto {
    id: i64,
    role: String,
    content: String,
    created_at: i64,
}
#[derive(Serialize)]
struct MigrationConversationDto {
    id: i64,
    title: String,
    created_at: i64,
    updated_at: i64,
    messages: Vec<MigrationMessageDto>,
}
#[derive(Serialize)]
struct MigrationExportDto {
    schema_version: u32,
    user_id: i64,
    exported_at: i64,
    conversations: Vec<MigrationConversationDto>,
}

/// Export the authenticated user's existing server conversations (and their
/// messages) as a JSON archive for one-time import into local (IndexedDB)
/// storage. Read-only: never mutates conversations. Ownership-scoped to the
/// requesting user. This endpoint is a temporary migration aid, not cloud sync.
async fn migrate_export(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<MigrationExportDto>, ApiError> {
    let svc = ChatService::new(state.db.clone());
    let conversations = svc.list_conversations(user.id).await?;
    let mut out = Vec::with_capacity(conversations.len());
    for c in conversations {
        let rows = svc.list_messages(user.id, c.id).await?;
        out.push(MigrationConversationDto {
            id: c.id,
            title: c.title,
            created_at: c.created_at,
            updated_at: c.updated_at,
            messages: rows
                .into_iter()
                .filter(|m| m.role == "user" || m.role == "assistant")
                .map(|m| MigrationMessageDto {
                    id: m.id,
                    role: m.role,
                    content: m.content,
                    created_at: m.created_at,
                })
                .collect(),
        });
    }
    Ok(Json(MigrationExportDto {
        schema_version: 1,
        user_id: user.id,
        exported_at: crate::auth::now_unix(),
        conversations: out,
    }))
}

// ---------------------------------------------------------------------------
// Local-data tool bridge result (Part 1)
// ---------------------------------------------------------------------------
#[derive(serde::Deserialize)]
struct ToolResultReq {
    request_id: String,
    result: serde_json::Value,
}

/// Receive the result of a client-side local-data tool (personal memory /
/// conversation search) for a pending turn request. The request is bound to the
/// authenticated user and is consumed once (no replay). The result is handed to
/// the awaiting inference loop, which resumes the model.
async fn tool_result(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(body): Json<ToolResultReq>,
) -> Result<StatusCode, ApiError> {
    // Bound the result payload so the browser can never feedback-loop a large blob.
    if body.result.to_string().len() > 128 * 1024 {
        return Err(ApiError::bad_request("tool result too large"));
    }
    // Resolve (consume) the pending request for this user. Returns false if the
    // request_id is unknown, already used, expired, or bound to another account.
    let delivered = state
        .local_tools
        .resolve(user.id, &body.request_id, Ok(body.result));
    if delivered {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(ApiError::bad_request("unknown or expired tool request"))
    }
}

#[derive(serde::Deserialize)]
struct EditMessageReq {
    content: String,
}

/// Edit one of the user's own messages in a conversation they own.
async fn edit_message(
    State(state): State<AppState>,
    Path((id, mid)): Path<(i64, i64)>,
    AuthUser(user): AuthUser,
    Json(body): Json<EditMessageReq>,
) -> Result<Json<MessageDto>, ApiError> {
    if body.content.trim().is_empty() {
        return Err(ApiError::bad_request("message cannot be empty"));
    }
    let svc = ChatService::new(state.db.clone());
    svc.edit_message(user.id, id, mid, &body.content).await?;
    let msg = svc
        .list_messages(user.id, id)
        .await?
        .into_iter()
        .find(|m| m.id == mid)
        .ok_or_else(|| ApiError::not_found("message"))?;
    Ok(Json(msg.into()))
}

async fn list_user_models(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<Vec<ModelDto>>, ApiError> {
    let rows = models::models_for_user(&state.db, user.id).await?;
    Ok(Json(rows.into_iter().map(Into::into).collect()))
}

#[derive(Serialize)]
struct LimitsDto {
    trial_request_limit: i64,
    trial_requests_used: i64,
    daily_request_limit: i64,
    daily_requests_used: i64,
    max_output_tokens: i64,
    max_concurrent_generations: i64,
    unlimited: bool,
}

async fn get_my_limits(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<LimitsDto>, ApiError> {
    let limits = crate::usage::get_limits(&state.db, user.id).await?;
    Ok(Json(LimitsDto {
        trial_request_limit: limits.trial_request_limit,
        trial_requests_used: limits.trial_requests_used,
        daily_request_limit: limits.daily_request_limit,
        daily_requests_used: limits.daily_requests_used,
        max_output_tokens: limits.max_output_tokens,
        max_concurrent_generations: limits.max_concurrent_generations,
        unlimited: limits.unlimited,
    }))
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------
/// Resolve the "auto" model for a turn to a concrete, user-authorized, enabled,
/// provider-available model — chosen deterministically (see `auto_router`). Returns
/// the internal `provider/identifier` ref the generator needs, plus the friendly
/// display name for any UI. Never exposes a provider id. If no candidate is usable,
/// falls back to the user's fixed default model (today's behavior) vs. erroring.
async fn resolve_auto_model(
    state: &AppState,
    user_id: i64,
    has_images: bool,
    effort: Option<&str>,
) -> Result<(String, String), ApiError> {
    use crate::providers::traits::ProviderStatus;

    let granted = models::models_for_user(&state.db, user_id).await?;
    let ctx = crate::auto_router::AutoContext {
        has_images,
        effort: effort.map(str::to_string),
    };
    let auto_cfg = crate::auto_router::AutoRouterConfig::load(&state.db).await;
    let _candidate_count = auto_cfg.candidate_count as usize;
    let failover_enabled = auto_cfg.failover_enabled;
    // Availability check: a candidate's provider must be Configured to be usable.
    let avail = |provider: &str| -> bool {
        state
            .providers
            .get(provider)
            .map(|p| p.availability().status == ProviderStatus::Configured)
            .unwrap_or(false)
    };
    if let Some(best) = crate::auto_router::best_with_config(&granted, &ctx, &avail, &auto_cfg) {
        let display = crate::auto_router::friendly_name(best);
        let internal = format!("{}/{}", best.provider, best.model_identifier);
        return Ok((internal, display));
    }
    // An explicit fallback may preserve service even when no routed candidate
    // provider is currently usable.  It is only accepted in provider/identifier form.
    if !failover_enabled && !auto_cfg.fallback_model.is_empty() {
        let (provider, ident) = auto_cfg.fallback_model.split_once('/').unwrap();
        if let Some(m) = granted
            .iter()
            .find(|m| m.provider == provider && m.model_identifier == ident)
        {
            if avail(provider) {
                return Ok((
                    auto_cfg.fallback_model.clone(),
                    crate::auto_router::friendly_name(m),
                ));
            }
        }
    }
    if !auto_cfg.fallback_model.is_empty() {
        let (provider, ident) = auto_cfg.fallback_model.split_once('/').unwrap();
        if let Some(m) = granted
            .iter()
            .find(|m| m.provider == provider && m.model_identifier == ident)
        {
            if avail(provider) {
                return Ok((
                    auto_cfg.fallback_model.clone(),
                    crate::auto_router::friendly_name(m),
                ));
            }
        }
    }
    // No usable Auto candidate → fall back to the user's fixed default model. The
    // default is guaranteed granted to every user at signup (auth/service.rs).
    let (internal, _m) = models::resolve_user_model(&state.db, user_id, "auto").await?;
    Ok((internal, "auto".to_string()))
}

/// The streaming chat endpoint (SSE).
async fn stream_chat(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(body): Json<StreamChatReq>,
) -> Result<Response, ApiError> {
    // The frontend sends a user-facing model name (e.g. `auto`); resolve it to
    // the internal provider/identifier and enforce access before streaming.
    // "auto" is a REAL model router now (not a fixed alias): pick the best
    // available granted+enabled model for this turn (effort + modality aware).
    let auto_routed = body.model == "auto";
    let internal_model = if auto_routed {
        let has_images = body
            .attachments
            .iter()
            .any(|a| a.mime.starts_with("image/"));
        resolve_auto_model(&state, user.id, has_images, body.thinking_level.as_deref())
            .await?
            .0
    } else {
        // Manual selection preserved: resolve the named model normally.
        let (internal_ref, _model) =
            models::resolve_user_model(&state.db, user.id, &body.model).await?;
        internal_ref
    };

    // Channel attachments through server-side validation (MIME allowlist + size
    // cap) regardless of what the client sent. Bytes are decoded into bounded
    // in-memory buffers, never persisted.
    if let Err(msg) =
        validate_attachments(&body.attachments, state.config.upload.max_per_file_bytes)
    {
        return Err(ApiError::new(
            axum::http::StatusCode::BAD_REQUEST,
            "invalid_attachment",
            msg,
        ));
    }

    let upload = state.config.upload;
    let attachments = decode_attachments(
        &body.attachments,
        upload.max_per_file_bytes,
        upload.max_total_bytes,
        upload.max_files,
    )
    .map_err(ApiError::bad_request)?;

    // Bound concurrent in-memory uploads. Acquire a permit before holding the
    // decoded buffers; it is released when the request (and its stream) drops.
    let upload_permit = if !attachments.is_empty() {
        match state.uploads.clone().acquire_owned().await {
            Ok(p) => Some(p),
            Err(_) => {
                return Err(ApiError::new(
                    axum::http::StatusCode::SERVICE_UNAVAILABLE,
                    "upload_busy",
                    "too many concurrent uploads; try again shortly",
                ))
            }
        }
    } else {
        None
    };

    // Ensure a conversation exists (create on the fly if none given).
    let conversation_id = match body.conversation_id {
        Some(id) => id,
        None => {
            let svc = ChatService::new(state.db.clone());
            svc.create_conversation(user.id).await?.id
        }
    };

    // Cancellation: propagate upstream if the client disconnects.
    let (cancel_tx, cancel_rx) = tokio::sync::watch::channel(false);

    let req = GenerateRequest {
        conversation_id,
        model: internal_model,
        requested_model: body.model.clone(),
        auto_routed,
        content: body.content,
        think_more: body.think_more,
        reasoning_effort: thinking_effort(body.thinking_level.as_deref()),
        attachments,
        upload_permit,
    };

    let generator = Generator::new(
        state.db,
        state.config,
        state.providers,
        state.tools,
        state.local_tools.clone(),
    );
    let stream = generator.stream(user.id, req, cancel_rx).await?;

    // Wrap the stream so that when it ends or is dropped (normal completion OR,
    // critically, a client disconnect / Stop button), we signal the cancel channel.
    // This makes `cancel_rx` observable to the loop and to the client, so the
    // backend stops promptly instead of running out its remaining tool passes.
    let cancel_tx = Arc::new(cancel_tx);
    let stream = CancelOnStreamEnd {
        inner: Box::pin(stream),
        on_end: cancel_tx.clone(),
    };

    let mut response = Sse::new(stream)
        .keep_alive(KeepAlive::new().interval(std::time::Duration::from_secs(30)))
        .into_response();

    // Streaming headers: prevent intermediaries (proxies/CDNs) from buffering the
    // event stream and deliver each SSE event immediately. `no-store` (not just
    // `no-cache`) ensures chat content — including any provisional tool output or
    // attachment-derived text — is never cached in a proxy or browser.
    let headers = response.headers_mut();
    headers.insert(
        axum::http::header::CONTENT_TYPE,
        axum::http::HeaderValue::from_static("text/event-stream"),
    );
    headers.insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-store, no-transform"),
    );
    headers.insert(
        axum::http::HeaderName::from_static("x-accel-buffering"),
        axum::http::HeaderValue::from_static("no"),
    );

    Ok(response)
}

// ---------------------------------------------------------------------------
// Stateless inference (local-first conversations)
// ---------------------------------------------------------------------------
#[derive(Deserialize)]
struct ContextMsg {
    role: String,
    content: String,
}

#[derive(Deserialize)]
struct InferChatReq {
    conversation_id: String,
    model: String,
    content: String,
    #[serde(default)]
    thinking_level: Option<String>,
    /// Prior conversation messages supplied by the client (IndexedDB-backed).
    #[serde(default)]
    context: Vec<ContextMsg>,
    #[serde(default)]
    attachments: Vec<AttachmentReq>,
}

/// Local-first chat endpoint. The client owns the conversation (IndexedDB) and
/// supplies its context here. The backend runs inference + the tool loop IN MEMORY
/// and records only operational usage/quota metadata — it never persists a
/// conversation or message record, and never logs the content.
async fn infer_chat(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(body): Json<InferChatReq>,
) -> Result<Response, ApiError> {
    // Validate context (roles + bounded size) BEFORE allocating.
    if body.context.len() > 100 {
        return Err(ApiError::bad_request("conversation context is too large"));
    }
    let mut context = Vec::with_capacity(body.context.len());
    for m in &body.context {
        let role = match m.role.as_str() {
            "user" => crate::providers::traits::ChatRole::User,
            "assistant" => crate::providers::traits::ChatRole::Assistant,
            // Client-supplied `system` role is REJECTED: only the backend may
            // construct trusted system instructions. A conversation summary or
            // custom instruction is untrusted historical/context content and must
            // be sent as `user`/`assistant` context, never promoted to `system`.
            _ => return Err(ApiError::bad_request("invalid message role in context")),
        };
        if m.content.len() > 1_000_000 {
            return Err(ApiError::bad_request("context message too large"));
        }
        context.push(crate::providers::traits::ChatMessage::new(role, &m.content));
    }

    // Resolve the model (server-authoritative; never trust client-supplied access).
    // "auto" is a real router: pick the best available granted+enabled model for
    // this turn (effort + modality aware). Manual selection is preserved.
    let auto_routed = body.model == "auto";
    let internal_model = if auto_routed {
        let has_images = body
            .attachments
            .iter()
            .any(|a| a.mime.starts_with("image/"));
        resolve_auto_model(&state, user.id, has_images, body.thinking_level.as_deref())
            .await?
            .0
    } else {
        let (internal_ref, _) = models::resolve_user_model(&state.db, user.id, &body.model).await?;
        internal_ref
    };

    // Validate + decode attachments (in-memory only).
    if let Err(msg) =
        validate_attachments(&body.attachments, state.config.upload.max_per_file_bytes)
    {
        return Err(ApiError::new(
            axum::http::StatusCode::BAD_REQUEST,
            "invalid_attachment",
            msg,
        ));
    }
    let upload = state.config.upload;
    let attachments = decode_attachments(
        &body.attachments,
        upload.max_per_file_bytes,
        upload.max_total_bytes,
        upload.max_files,
    )
    .map_err(ApiError::bad_request)?;
    let upload_permit = if !attachments.is_empty() {
        match state.uploads.clone().acquire_owned().await {
            Ok(p) => Some(p),
            Err(_) => {
                return Err(ApiError::new(
                    axum::http::StatusCode::SERVICE_UNAVAILABLE,
                    "upload_busy",
                    "too many concurrent uploads; try again shortly",
                ))
            }
        }
    } else {
        None
    };

    let (cancel_tx, cancel_rx) = tokio::sync::watch::channel(false);

    // conversation_id is a client UUID; the stateless path treats it as opaque
    // correlation only (never persisted).
    if body.conversation_id.len() > 128 {
        return Err(ApiError::bad_request("conversation id too long"));
    }

    let req = GenerateRequest {
        conversation_id: 0, // unused for storage in stateless mode
        model: internal_model,
        requested_model: body.model.clone(),
        auto_routed,
        content: body.content,
        think_more: false,
        reasoning_effort: thinking_effort(body.thinking_level.as_deref()),
        attachments,
        upload_permit,
    };
    let generator = Generator::new(
        state.db.clone(),
        state.config.clone(),
        state.providers.clone(),
        state.tools.clone(),
        state.local_tools.clone(),
    );
    let stream = generator
        .stream_stateless(user.id, req, context, cancel_rx)
        .await?;

    let cancel_tx = Arc::new(cancel_tx);
    let stream = CancelOnStreamEnd {
        inner: Box::pin(stream),
        on_end: cancel_tx.clone(),
    };

    let mut response = Sse::new(stream)
        .keep_alive(KeepAlive::new().interval(std::time::Duration::from_secs(30)))
        .into_response();
    let headers = response.headers_mut();
    headers.insert(
        axum::http::header::CONTENT_TYPE,
        axum::http::HeaderValue::from_static("text/event-stream"),
    );
    headers.insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-store, no-transform"),
    );
    headers.insert(
        axum::http::HeaderName::from_static("x-accel-buffering"),
        axum::http::HeaderValue::from_static("no"),
    );
    Ok(response)
}
