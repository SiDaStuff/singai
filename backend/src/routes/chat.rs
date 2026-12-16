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
        .route("/api/usage", get(get_my_usage))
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
        // The internal provider token is deliberately never exposed to the user
        // frontend. The user-facing id is the model's display name (the canonical
        // Auto model keeps the bare name `auto`), so the selector lists distinct
        // models without ever showing a provider id such as `logfare` or `fasfas`.
        let full_id = models::user_model_id(&m);
        let display_name = m.display_name.clone();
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
    /// Per-request auto variant override for Auto routing: `auto` | `strong` |
    /// `fast`. Omitted/empty uses the admin-configured default.
    #[serde(default)]
    auto_variant: Option<String>,
    /// Optional media attachments from the composer (image/video PDFs etc.).
    /// The backend validates MIME + size independently of the client.
    #[serde(default)]
    attachments: Vec<AttachmentReq>,
    /// The client's operating system ("windows" | "macos" | "linux" | …). Lets
    /// the model know the real environment so it never assumes the wrong shell.
    #[serde(default)]
    platform: Option<String>,
}

#[derive(Deserialize)]
struct AttachmentReq {
    /// Stable client-assigned id for this file, so the model can reference it in
    /// view_attachment / edit tools. Optional (older clients omit it); a stable
    /// id is generated server-side when absent.
    #[serde(default)]
    id: Option<String>,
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
        // MediaRecorder's default container on Chromium/Android (mic recordings).
        "audio/webm",
        // Safari's MediaRecorder output.
        "audio/mp4",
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
        // Pre-check the *encoded* length before decoding: base64 is ~4/3 the
        // decoded size, so an oversized attachment is rejected without first
        // allocating the full decoded buffer (bounds peak memory under abuse).
        let max_b64 = max_per_file
            .saturating_mul(4)
            .saturating_div(3)
            .saturating_add(8);
        if b64.len() as u64 > max_b64 {
            return Err(format!(
                "attachment \"{}\" violates the per-file limit ({max_per_file} bytes)",
                a.name
            ));
        }
        // Running-total pre-check against the remaining budget.
        if total.saturating_add(b64.len() as u64 / 4 * 3) > max_total {
            return Err(format!(
                "total attachment size exceeds the limit ({max_total} bytes)"
            ));
        }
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
        let id =
            a.id.clone()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| format!("att-{}", out.len() + 1));
        out.push(crate::chat::stream::GenerateAttachment {
            id,
            name: a.name.clone(),
            mime: a.mime.clone(),
            bytes,
        });
    }
    Ok(out)
}

/// Normalize the user-facing effort level while preserving `ultra` as the
/// workflow marker. The stream maps that marker to provider `max` and can fall
/// back to `xhigh`, then `high`, only when the provider rejects the effort value.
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
    // The chat selector lists only chat models. Image generation/edit/variation
    // models stay granted for the image tools but are never offered here.
    let rows = models::models_for_user(&state.db, user.id).await?;
    // Capture the granted ids BEFORE `rows` is consumed below (the Auto gate
    // needs them to check access to the administrator-approved list).
    let granted_ids: std::collections::HashSet<i64> = rows.iter().map(|m| m.id).collect();
    let mut out: Vec<ModelDto> = rows
        .into_iter()
        .filter(|m| m.supports_operation("chat"))
        .map(Into::into)
        .collect();

    // Auto is ALWAYS offered to every account. The catalog / admin-approved Auto
    // list is the authority, not the per-user grant table, so a brand-new or
    // grant-less account can still use Auto. (Previously Auto was hidden unless
    // the user held a grant to an approved model — a new account saw
    // "unrecognized model auto".)
    let _ = &granted_ids; // retained for context; Auto no longer gates on grants
    let should_offer_auto = true;

    if should_offer_auto && !out.iter().any(|m| m.full_id == "auto") {
        // Auto routes across the granted+enabled chat models, so its usable
        // context is the LARGEST window among them (the router prefers a
        // within-budget model, and a larger turn routes to the biggest one). This
        // gives the context indicator a real number instead of "n/a"; None only
        // when no candidate advertises a window at all.
        let auto_ctx = out.iter().filter_map(|m| m.context_window).max();
        let auto_out = out.iter().filter_map(|m| m.max_output_tokens).max();
        if let Some(mut auto) = models::find_model(&state.db, "logfare", "auto")
            .await?
            .filter(|m| m.enabled)
        {
            if auto.context_window.is_none() {
                auto.context_window = auto_ctx;
            }
            if auto.max_output_tokens.is_none() {
                auto.max_output_tokens = auto_out;
            }
            out.insert(0, auto.into());
        } else {
            out.insert(
                0,
                ModelDto {
                    id: 0,
                    display_name: "Auto".to_string(),
                    full_id: "auto".to_string(),
                    supports_tools: true,
                    input_modalities: vec!["text", "image"],
                    context_window: auto_ctx,
                    max_output_tokens: auto_out,
                },
            );
        }
    }
    Ok(Json(out))
}

/// The signed-in user's own usage and credit summary (account page).
#[derive(Serialize)]
struct MyUsageDto {
    summary: crate::usage::wallet::WalletSummary,
    by_model: Vec<crate::usage::wallet::ModelUsageTotal>,
    grants: Vec<crate::usage::wallet::ActiveGrant>,
}

async fn get_my_usage(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<MyUsageDto>, ApiError> {
    let now = crate::auth::now_unix();
    let summary = crate::usage::wallet::summary(&state.db, user.id, now)
        .await
        .map_err(|_| ApiError::internal())?;
    let by_model = crate::usage::wallet::usage_by_model(&state.db, user.id, 20)
        .await
        .map_err(|_| ApiError::internal())?;
    let grants = crate::usage::wallet::active_grants(&state.db, user.id)
        .await
        .map_err(|_| ApiError::internal())?;
    Ok(Json(MyUsageDto {
        summary,
        by_model,
        grants,
    }))
}

#[derive(Serialize)]
struct LimitsDto {
    max_concurrent_generations: i64,
    unlimited: bool,
    credits_remaining: i64,
    guest_starter_credits: Option<i64>,
}

async fn get_my_limits(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<LimitsDto>, ApiError> {
    if user.role == "guest" {
        crate::usage::wallet::initialize_guest_account(&state.db, user.id)
            .await
            .map_err(|_| ApiError::internal())?;
    }
    let limits = crate::usage::get_limits(&state.db, user.id).await?;
    Ok(Json(LimitsDto {
        max_concurrent_generations: limits.max_concurrent_generations,
        unlimited: limits.unlimited,
        credits_remaining: crate::usage::wallet::available(&state.db, user.id)
            .await
            .map_err(|_| ApiError::internal())?,
        guest_starter_credits: (user.role == "guest")
            .then_some(crate::usage::wallet::GUEST_STARTER_CREDITS),
    }))
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------
/// Approximate prompt-token estimate for the context-limit gate. `chars` is the
/// total character count of the turn prompt (system + history + current message);
/// a small fixed allowance covers the base system prompt and tool guidance.
fn estimate_prompt_tokens(chars: usize) -> i64 {
    // ~4 chars/token plus a ~1.5k-token allowance for the base system prompt and
    // effort-mode/tool guidance that the generator injects.
    const SYSTEM_ALLOWANCE_TOKENS: i64 = 1_500;
    (chars as u64).div_ceil(4) as i64 + SYSTEM_ALLOWANCE_TOKENS
}

/// The full Auto resolution: the primary model ref/display, plus a ranked list of
/// every usable candidate `(provider/identifier, provider box)` that forms the
/// silent failover chain. The candidates are ordered best-first so the generator
/// can try each in turn if the top one's upstream fails before streaming.
pub struct AutoResolution {
    pub primary_ref: String,
    pub primary_display: String,
    pub candidates: Vec<(String, crate::providers::ProviderBox)>,
}

/// Resolve the full ranked Auto candidate chain for this turn.
///
/// * Administrator-approved list configured → that priority order is the chain.
/// * No list → deterministic scoring order over every granted+enabled model.
/// * An explicit fallback model and the canonical Auto default are appended as
///   last-resort candidates so a single failing upstream never hard-errors.
// The candidate chain is resolved from several loosely-related request facts;
// bundling them into a struct would obscure this read-only query helper.
#[allow(clippy::too_many_arguments)]
pub async fn resolve_auto_candidates(
    state: &AppState,
    providers: &crate::providers::ProviderRegistry,
    user_id: i64,
    has_images: bool,
    effort: Option<&str>,
    auto_variant: Option<&str>,
    prompt: &str,
    prompt_tokens_estimate: Option<i64>,
) -> Result<AutoResolution, ApiError> {
    use crate::providers::traits::ProviderStatus;

    // Only chat-capable models may serve a chat turn. Image-generation/edit/
    // variation models cannot answer a chat request, so they are never routed a
    // text turn.
    //
    // IMPORTANT: Auto is available to EVERY account regardless of per-user model
    // grants. The catalog / administrator-approved Auto list is the authority —
    // not the grant table — so a brand-new or stripped account can always use
    // Auto. (Previously an account with no grants got "unrecognized model auto"
    // because the candidates were intersected with its empty grant set.)
    let approved = models::auto_model_ids(&state.db).await?;
    let candidates: Vec<models::Model> = if approved.is_empty() {
        // No approved list configured: Auto may route across every enabled
        // chat-capable model in the catalog.
        models::enabled_models(&state.db)
            .await?
            .into_iter()
            .filter(|m| m.supports_operation("chat"))
            .collect()
    } else {
        // Approved list configured: use those models (enabled + chat-capable),
        // resolved from the catalog WITHOUT a per-user-grant intersection.
        let enabled = models::enabled_models(&state.db).await?;
        approved
            .iter()
            .filter_map(|id| enabled.iter().find(|m| m.id == *id).cloned())
            .filter(|m| m.supports_operation("chat"))
            .collect()
    };
    // The full enabled catalog, used to resolve the admin-configured fallback
    // model (which may not be in the approved Auto list).
    let catalog = models::enabled_models(&state.db).await?;
    let ctx = crate::auto_router::AutoContext {
        has_images,
        effort: effort.map(str::to_string),
        auto_variant: auto_variant.map(str::to_string),
        prompt_chars: prompt.chars().count(),
        looks_technical: crate::auto_router::looks_technical(prompt),
        // Token estimate for the context-limit eligibility gate. Callers pass the
        // best estimate they have of the LLM's real prompt size (history +
        // current message + a system-prompt allowance). `None` disables the gate
        // for this turn (never over-exclude on an unknown prompt).
        estimated_prompt_tokens: prompt_tokens_estimate,
        // Measured benchmark scores (strength/speed/reliability) loaded once per
        // turn; empty when benchmarking hasn't run yet, in which case the router
        // falls back to its static rules unchanged.
        measured: crate::auto_probe::load_measured_scores(&state.db).await,
    };
    let auto_cfg = crate::auto_router::AutoRouterConfig::load(&state.db).await;
    // Availability check: a candidate's provider must be Configured to be usable.
    let avail = |provider: &str| -> bool {
        providers
            .get(provider)
            .map(|p| p.availability().status == ProviderStatus::Configured)
            .unwrap_or(false)
    };

    // Build the ranked candidate list (best first). This is the failover chain.
    let ranked: Vec<&models::Model> = if approved.is_empty() {
        crate::auto_router::rank_with_config(&candidates, &ctx, &auto_cfg)
    } else {
        // Administrator priority list: the enumeration order IS the chain.
        priority_order(&candidates, &ctx, &auto_cfg)
    };

    // Materialize the provider-backed candidates (skip providers not configured).
    let mut chain: Vec<(String, crate::providers::ProviderBox)> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut primary_model: Option<models::Model> = None;
    for m in &ranked {
        let model_ref = format!("{}/{}", m.provider, m.model_identifier);
        if !seen.insert(model_ref.clone()) {
            continue;
        }
        if let Some(boxed) = providers.get(&m.provider) {
            if avail(&m.provider) {
                if primary_model.is_none() {
                    primary_model = Some((*m).clone());
                }
                chain.push((model_ref, boxed.clone()));
            }
        }
    }

    // An explicit fallback model may extend service when no routed candidate
    // provider is usable. Only accepted in provider/identifier form, and never
    // for a vision turn unless it actually accepts images.
    if !auto_cfg.fallback_model.is_empty() && primary_model.is_none() {
        if let Some((provider, ident)) = auto_cfg.fallback_model.split_once('/') {
            if let Some(provider_box) = providers.get(provider) {
                if avail(provider) {
                    let m = catalog
                        .iter()
                        .find(|m| m.provider == provider && m.model_identifier == ident);
                    let vision_ok =
                        !has_images || m.map(|m| m.accepts_image_input()).unwrap_or(false);
                    if vision_ok {
                        if let Some(m) = m {
                            primary_model = Some(m.clone());
                        }
                        chain.push((auto_cfg.fallback_model.clone(), provider_box.clone()));
                    }
                }
            }
        }
    }

    if let Some(best) = primary_model {
        let display = crate::auto_router::friendly_name(&best);
        let internal = format!("{}/{}", best.provider, best.model_identifier);
        tracing::info!(
            user_id,
            auto = true,
            provider = %best.provider,
            model = %best.model_identifier,
            candidates = chain.len(),
            "auto mode resolved model"
        );
        return Ok(AutoResolution {
            primary_ref: internal,
            primary_display: display,
            candidates: chain,
        });
    }

    // A vision turn with no vision-capable candidate must FAIL clearly — never
    // fall through to the text-only default model below (that silently sends an
    // image to a model that cannot see it).
    if has_images && primary_model.is_none() {
        return Err(ApiError::bad_request(
            "No image-capable model is available for this attachment. Pick a model that \
             accepts images, or attach text/files instead. An administrator can grant a \
             vision-capable model to this account.",
        ));
    }

    // No usable Auto candidate → fall back to the canonical Auto model, which is
    // always available to every account (see `list_user_models`).
    let (internal, m) = models::resolve_user_model(&state.db, user_id, "auto").await?;
    tracing::info!(
        user_id,
        auto = true,
        fallback_default = true,
        "auto mode fell back to the user's default model"
    );
    // Include the default model's provider in the chain so the turn can still run.
    let mut chain = chain;
    if let Some(provider_box) = providers.get(&m.provider) {
        chain.push((internal.clone(), provider_box.clone()));
    }
    Ok(AutoResolution {
        primary_ref: internal,
        primary_display: models::user_facing_name(&m),
        candidates: chain,
    })
}

/// The administrator-priority ordering as a ranked slice (highest priority
/// first), respecting image eligibility. Returns the FULL ordered set (not just
/// the first), so it can seed the failover chain.
fn priority_order<'a>(
    candidates: &'a [models::Model],
    ctx: &crate::auto_router::AutoContext,
    cfg: &crate::auto_router::AutoRouterConfig,
) -> Vec<&'a models::Model> {
    let mut eligible: Vec<&models::Model> = candidates.iter().collect();
    if ctx.has_images {
        let vision: Vec<&models::Model> = eligible
            .iter()
            .copied()
            .filter(|m| m.accepts_image_input())
            .collect();
        if !vision.is_empty() {
            eligible = vision;
        } else if !cfg.allow_text_fallback_for_images {
            return Vec::new();
        }
    }
    if !cfg.failover_enabled {
        eligible.truncate(1);
    }
    eligible
}

/// The streaming chat endpoint (SSE).
async fn stream_chat(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(body): Json<StreamChatReq>,
) -> Result<Response, ApiError> {
    if user.role == "guest" {
        return Err(ApiError::forbidden(
            "Guest conversations must use local chat.",
        ));
    }

    // The frontend sends a user-facing model name (e.g. `auto`); resolve it to
    // the internal provider/identifier and enforce access before streaming.
    // "auto" is a REAL model router now (not a fixed alias): pick the best
    // available granted+enabled model for this turn (effort + modality aware).
    // The provider registry is built ONCE and shared with the generator below —
    // building it is the most expensive per-request step (DB reads + client
    // construction), so resolve + generate must not do it twice.
    let auto_routed = body.model == "auto";
    let providers = Arc::new(crate::providers::build_registry_db(&state.config, &state.db).await);
    let (internal_model, failover_provider) = if auto_routed {
        let has_images = body
            .attachments
            .iter()
            .any(|a| a.mime.starts_with("image/"));
        let resolution = resolve_auto_candidates(
            &state,
            &providers,
            user.id,
            has_images,
            body.thinking_level.as_deref(),
            body.auto_variant.as_deref(),
            &body.content,
            Some(estimate_prompt_tokens(body.content.chars().count())),
        )
        .await?;
        // Build the silent failover chain: when one candidate's upstream fails
        // before streaming, the next is tried transparently — the user never sees
        // a hard error for a single bad model.
        let failover = if resolution.candidates.len() > 1 {
            Some(Arc::new(
                crate::providers::rotate::FailoverProvider::new(
                    "auto",
                    resolution.candidates.clone(),
                )
                .with_db(state.db.clone()),
            ) as crate::providers::ProviderBox)
        } else {
            None
        };
        (resolution.primary_ref, failover)
    } else {
        // Manual selection preserved: resolve the named model normally.
        let (internal_ref, _model) =
            models::resolve_user_model(&state.db, user.id, &body.model).await?;
        (internal_ref, None)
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
    let upload_permit = if body.attachments.is_empty() {
        None
    } else {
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
    };
    let attachments = decode_attachments(
        &body.attachments,
        upload.max_per_file_bytes,
        upload.max_total_bytes,
        upload.max_files,
    )
    .map_err(ApiError::bad_request)?;

    // Ensure a conversation exists (create on the fly if none given).
    let conversation_id = match body.conversation_id {
        Some(id) => id,
        None => {
            let svc = ChatService::new(state.db.clone());
            svc.create_conversation(user.id).await?.id
        }
    };

    // When the admin enabled the embedding pipeline, index the turn's attached
    // documents (extract → chunk → embed → store) so the `search_attachments`
    // tool can answer questions about them. Bounded by the upload semaphore the
    // turn already holds; failures are logged and never fail the chat turn.
    if !attachments.is_empty() {
        let _ = crate::embedding::index_attachments(
            &state.db,
            &state.config,
            &crate::embedding::http_client(),
            user.id,
            conversation_id,
            &attachments,
        )
        .await;
    }

    // Cancellation: propagate upstream if the client disconnects.
    let (cancel_tx, cancel_rx) = tokio::sync::watch::channel(false);

    let req = GenerateRequest {
        conversation_id,
        workspace_agent_mode: None,
        model: internal_model,
        requested_model: body.model.clone(),
        auto_routed,
        content: body.content,
        think_more: body.think_more,
        reasoning_effort: thinking_effort(body.thinking_level.as_deref()),
        attachments,
        upload_permit,
        failover_provider,
        platform: body.platform.clone(),
        tools_enabled: user.role != "guest" && verification_sensitive_features_allowed(&user),
        max_output_tokens: (user.role == "guest").then_some(2048),
    };

    let generator = Generator::new(
        state.db,
        state.config,
        providers,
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

/// Stateless inference (local-first conversations)
/// ---------------------------------------------------------------------------
/// Stable 64-bit key for a stateless (local-first) conversation, derived from
/// the client's UUID. FNV-1a; used purely as a namespace for embedding chunks
/// so indexing and `search_attachments` correlate within one (user, chat).
/// It is never stored or exposed as the conversation id.
fn stateless_conversation_key(conversation_id: &str) -> i64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in conversation_id.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    // Fold to i64 range deterministically (never return a derive-able 0/1 clash
    // with a real row id is irrelevant here since stateless turns never persist).
    (h ^ (h >> 32)) as i64
}
#[derive(Deserialize)]
struct ContextMsg {
    role: String,
    content: String,
}

#[derive(Deserialize)]
struct InferChatReq {
    /// Client-selected local command policy. Does not grant server capabilities.
    #[serde(default)]
    workspace_agent_mode: Option<crate::chat::stream::WorkspaceAgentMode>,
    conversation_id: String,
    model: String,
    content: String,
    #[serde(default)]
    thinking_level: Option<String>,
    /// Per-request auto variant override: `auto` | `strong` | `fast`.
    #[serde(default)]
    auto_variant: Option<String>,
    /// Prior conversation messages supplied by the client (IndexedDB-backed).
    #[serde(default)]
    context: Vec<ContextMsg>,
    #[serde(default)]
    attachments: Vec<AttachmentReq>,
    /// The client's operating system, so the model knows the real environment.
    #[serde(default)]
    platform: Option<String>,
    /// A restricted summary request can opt out of all tools. Cannot grant access.
    #[serde(default = "tools_enabled_by_default")]
    tools_enabled: bool,
    #[serde(default)]
    max_output_tokens: Option<u64>,
}

fn tools_enabled_by_default() -> bool {
    true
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
    if user.role == "guest" {
        if !body.attachments.is_empty() {
            return Err(ApiError::new(axum::http::StatusCode::FORBIDDEN, "guest_feature_unavailable",
                "Guest chat supports text messages. Create an account to use attachments, or send your question without the file."));
        }
    }

    if user.role == "guest" {
        check_guest_inference_limit(&state.db, user.id).await?;
    }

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
    // The registry is built once and shared with the generator (see stream_chat).
    let auto_routed = body.model == "auto";
    let providers = Arc::new(crate::providers::build_registry_db(&state.config, &state.db).await);
    let (internal_model, failover_provider) = if auto_routed {
        let has_images = body
            .attachments
            .iter()
            .any(|a| a.mime.starts_with("image/"));
        // The stateless path knows the full turn prompt (client-supplied history +
        // the current message), so the context-limit gate can judge accurately.
        let full_prompt_chars: usize = body.content.chars().count()
            + context
                .iter()
                .map(|m| m.content.chars().count())
                .sum::<usize>();
        let resolution = resolve_auto_candidates(
            &state,
            &providers,
            user.id,
            has_images,
            body.thinking_level.as_deref(),
            body.auto_variant.as_deref(),
            &body.content,
            Some(estimate_prompt_tokens(full_prompt_chars)),
        )
        .await?;
        // Build the silent failover chain: when one candidate's upstream fails
        // before streaming, the next is tried transparently — the user never sees
        // a hard error for a single bad model.
        let failover = if resolution.candidates.len() > 1 {
            Some(Arc::new(
                crate::providers::rotate::FailoverProvider::new(
                    "auto",
                    resolution.candidates.clone(),
                )
                .with_db(state.db.clone()),
            ) as crate::providers::ProviderBox)
        } else {
            None
        };
        (resolution.primary_ref, failover)
    } else {
        let (internal_ref, _) = models::resolve_user_model(&state.db, user.id, &body.model).await?;
        (internal_ref, None)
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
    let upload_permit = if body.attachments.is_empty() {
        None
    } else {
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
    };
    let attachments = decode_attachments(
        &body.attachments,
        upload.max_per_file_bytes,
        upload.max_total_bytes,
        upload.max_files,
    )
    .map_err(ApiError::bad_request)?;

    // conversation_id is a client UUID; the stateless path treats it as opaque
    // correlation only (never persisted).
    if body.conversation_id.len() > 128 {
        return Err(ApiError::bad_request("conversation id too long"));
    }

    // Stable per-conversation key derived from the client UUID (FNV-1a 64-bit),
    // so the stateless path's indexing and the `search_attachments` tool share
    // one namespace per (user, conversation) without storing the raw UUID.
    let stateless_cid = stateless_conversation_key(&body.conversation_id);

    // When the admin enabled the embedding pipeline, index the turn's attached
    // documents (extract -> chunk -> embed -> store) so the `search_attachments`
    // tool can answer questions about them. Bounded by the upload semaphore the
    // turn already holds; failures are logged and never fail the chat turn.
    if !attachments.is_empty() {
        let _ = crate::embedding::index_attachments(
            &state.db,
            &state.config,
            &crate::embedding::http_client(),
            user.id,
            stateless_cid,
            &attachments,
        )
        .await;
    }

    let (cancel_tx, cancel_rx) = tokio::sync::watch::channel(false);

    let req = GenerateRequest {
        conversation_id: stateless_cid,
        workspace_agent_mode: body.workspace_agent_mode,
        model: internal_model,
        requested_model: body.model.clone(),
        auto_routed,
        content: body.content,
        think_more: false,
        reasoning_effort: thinking_effort(body.thinking_level.as_deref()),
        attachments,
        upload_permit,
        failover_provider,
        platform: body.platform.clone(),
        tools_enabled: body.tools_enabled
            && user.role != "guest"
            && verification_sensitive_features_allowed(&user),
        max_output_tokens: if user.role == "guest" {
            Some(body.max_output_tokens.unwrap_or(2048).clamp(1, 2048))
        } else {
            body.max_output_tokens.map(|tokens| tokens.clamp(1, 16384))
        },
    };
    let generator = Generator::new(
        state.db.clone(),
        state.config.clone(),
        providers,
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

fn verification_sensitive_features_allowed(user: &crate::auth::User) -> bool {
    user.email_verified_at.is_some()
        || crate::auth::now_unix() - user.created_at
            < crate::middleware::EMAIL_VERIFICATION_GRACE_SECONDS
}

/// Keep anonymous inference bounded even if a browser repeatedly creates guest
/// identities. The proxy also applies its existing per-IP request limits.
async fn check_guest_inference_limit(db: &sqlx::SqlitePool, user_id: i64) -> Result<(), ApiError> {
    let now = crate::auth::now_unix();
    sqlx::query("DELETE FROM guest_inference_events WHERE created_at < ?")
        .bind(now - 24 * 60 * 60)
        .execute(db)
        .await
        .map_err(|_| ApiError::internal())?;

    let inserted = sqlx::query(
        "INSERT INTO guest_inference_events (user_id, created_at)
         SELECT ?, ?
         WHERE (SELECT COUNT(*) FROM guest_inference_events
                WHERE user_id = ? AND created_at >= ?) < 6
           AND (SELECT COUNT(*) FROM guest_inference_events
                WHERE user_id = ? AND created_at >= ?) < 20",
    )
    .bind(user_id)
    .bind(now)
    .bind(user_id)
    .bind(now - 60 * 60)
    .bind(user_id)
    .bind(now - 24 * 60 * 60)
    .execute(db)
    .await
    .map_err(|_| ApiError::internal())?;

    if inserted.rows_affected() == 0 {
        return Err(ApiError::new(axum::http::StatusCode::TOO_MANY_REQUESTS, "guest_rate_limited",
            "Guest chat has reached its temporary request limit. Wait and try again, or create an account. Your remaining credits are unchanged by this limit."));
    }
    Ok(())
}

#[cfg(test)]
mod guest_limit_tests {
    use super::{check_guest_inference_limit, thinking_effort};
    use crate::{auth, config::Config, database};
    use std::sync::Arc;

    #[test]
    fn user_effort_levels_keep_ultra_as_workflow_marker() {
        assert_eq!(thinking_effort(Some("low")).as_deref(), Some("low"));
        assert_eq!(thinking_effort(Some("medium")).as_deref(), Some("medium"));
        assert_eq!(thinking_effort(Some("high")).as_deref(), Some("high"));
        assert_eq!(thinking_effort(Some("ultra")).as_deref(), Some("ultra"));
        assert_eq!(thinking_effort(Some("xhigh")).as_deref(), Some("medium"));
    }

    #[tokio::test]
    async fn anonymous_inference_is_limited_per_guest_session() {
        let db = database::init("sqlite::memory:").await.unwrap();
        database::run_migrations(&db).await.unwrap();
        let config = Arc::new(Config::load());
        let email: Arc<dyn auth::email::EmailSender + Send + Sync> =
            Arc::new(auth::email::NullEmailSender);
        let service = auth::service::AuthService::new(db.clone(), config, email);
        let (guest, _) = service.create_guest("balanced").await.unwrap();

        for _ in 0..6 {
            check_guest_inference_limit(&db, guest.id).await.unwrap();
        }
        let error = check_guest_inference_limit(&db, guest.id)
            .await
            .unwrap_err();
        assert_eq!(error.status, axum::http::StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(error.code, "guest_rate_limited");
    }
}
