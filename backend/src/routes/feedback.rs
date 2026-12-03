//! Message feedback (like / dislike) and user support messages.
//!
//! Feedback: one rating per (user, conversation, message) — the latest write
//! wins; DELETE removes it. Ratings feed the admin analytics view only; the
//! local-first app stores messages client-side, so ids arrive as opaque strings.
//!
//! Support: a user submits a subject+body message to the admins. Spam/abuse
//! protection: per-user rate limit (max 5 open messages per hour) + strict
//! length caps + trimmed bodies. Admin endpoints list/resolve the inbox.

use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::errors::ApiError;
use crate::middleware::AuthUser;
use crate::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        // user
        .route("/api/feedback", post(set_feedback).delete(clear_feedback))
        .route("/api/support", post(submit_support))
        .route("/api/support/mine", get(my_support))
        // speech-to-text for the composer mic button (audio held in RAM only)
        .route("/api/audio/transcriptions", post(transcribe))
        // admin
        .route("/api/admin/feedback/summary", get(feedback_summary))
        .route("/api/admin/support", get(list_support))
        .route("/api/admin/support/:id", post(resolve_support))
}

// ---------------------------------------------------------------------------
// Feedback
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct FeedbackReq {
    conversation_id: String,
    message_id: String,
    /// `like` | `dislike`
    rating: String,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    model: Option<String>,
}

const MAX_ID_LEN: usize = 128;
const MAX_REASON_LEN: usize = 2_000;

fn validate_ids(conversation_id: &str, message_id: &str) -> Result<(), ApiError> {
    if conversation_id.trim().is_empty() || message_id.trim().is_empty() {
        return Err(ApiError::bad_request(
            "conversation_id and message_id are required",
        ));
    }
    if conversation_id.len() > MAX_ID_LEN || message_id.len() > MAX_ID_LEN {
        return Err(ApiError::bad_request("id too long"));
    }
    Ok(())
}

async fn set_feedback(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(body): Json<FeedbackReq>,
) -> Result<Json<Value>, ApiError> {
    validate_ids(&body.conversation_id, &body.message_id)?;
    let rating = body.rating.as_str();
    if rating != "like" && rating != "dislike" {
        return Err(ApiError::bad_request("rating must be 'like' or 'dislike'"));
    }
    let reason = body
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| {
            // Truncate by character count (never a byte slice): the reason is
            // free-text and routinely non-ASCII, and a byte slice here would panic
            // the request handler on a multi-byte boundary.
            if s.chars().count() > MAX_REASON_LEN {
                s.chars().take(MAX_REASON_LEN).collect()
            } else {
                s.to_string()
            }
        });
    let model = body
        .model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 128)
        .map(str::to_string);
    let now = unixepoch();

    let result = sqlx::query(
        "INSERT INTO message_feedback
             (user_id, conversation_id, message_id, rating, reason, model, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, conversation_id, message_id) DO UPDATE SET
             rating = excluded.rating,
             reason = excluded.reason,
             model = excluded.model,
             updated_at = excluded.updated_at",
    )
    .bind(user.id)
    .bind(body.conversation_id.trim())
    .bind(body.message_id.trim())
    .bind(rating)
    .bind(reason)
    .bind(model)
    .bind(now)
    .bind(now)
    .execute(&state.db)
    .await
    .map_err(|_| ApiError::internal())?;

    if result.rows_affected() == 0 {
        return Err(ApiError::internal());
    }
    Ok(Json(json!({ "status": "ok" })))
}

#[derive(Deserialize)]
struct FeedbackClearReq {
    conversation_id: String,
    message_id: String,
}

async fn clear_feedback(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(body): Json<FeedbackClearReq>,
) -> Result<StatusCode, ApiError> {
    validate_ids(&body.conversation_id, &body.message_id)?;
    sqlx::query(
        "DELETE FROM message_feedback WHERE user_id = ? AND conversation_id = ? AND message_id = ?",
    )
    .bind(user.id)
    .bind(body.conversation_id.trim())
    .bind(body.message_id.trim())
    .execute(&state.db)
    .await
    .map_err(|_| ApiError::internal())?;
    Ok(StatusCode::NO_CONTENT)
}

async fn feedback_summary(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<Value>, ApiError> {
    require_admin(user.role.as_str())?;
    // Counts by rating over recent windows, plus the last 50 free-text reasons.
    let likes: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM message_feedback WHERE rating = 'like'")
            .fetch_one(&state.db)
            .await
            .map_err(|_| ApiError::internal())?;
    let dislikes: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM message_feedback WHERE rating = 'dislike'")
            .fetch_one(&state.db)
            .await
            .map_err(|_| ApiError::internal())?;
    let recent: Vec<(String, Option<String>, Option<String>, i64)> = sqlx::query_as(
        "SELECT f.rating, f.reason, f.model, f.created_at FROM message_feedback f
         ORDER BY f.created_at DESC LIMIT 50",
    )
    .fetch_all(&state.db)
    .await
    .map_err(|_| ApiError::internal())?;
    let recent = recent
        .into_iter()
        .map(|(rating, reason, model, created_at)| {
            json!({ "rating": rating, "reason": reason, "model": model, "created_at": created_at })
        })
        .collect::<Vec<_>>();
    Ok(Json(
        json!({ "likes": likes, "dislikes": dislikes, "recent": recent }),
    ))
}

// ---------------------------------------------------------------------------
// Support
// ---------------------------------------------------------------------------

const SUPPORT_SUBJECT_MAX: usize = 200;
const SUPPORT_BODY_MAX: usize = 8_000;
/// Spam protection: at most 5 open tickets per user per hour.
const SUPPORT_MAX_OPEN_PER_HOUR: i64 = 5;

#[derive(Deserialize)]
struct SupportReq {
    subject: String,
    body: String,
}

async fn submit_support(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(body): Json<SupportReq>,
) -> Result<Json<Value>, ApiError> {
    let subject = body.subject.trim();
    let text = body.body.trim();
    if subject.is_empty() || text.is_empty() {
        return Err(ApiError::bad_request("subject and body are required"));
    }
    if subject.len() > SUPPORT_SUBJECT_MAX || text.len() > SUPPORT_BODY_MAX {
        return Err(ApiError::bad_request(
            "the message is too long (subject ≤ 200 chars, body ≤ 8000 chars)",
        ));
    }
    let now = unixepoch();
    let open_recent: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM support_messages
         WHERE user_id = ? AND status = 'open' AND created_at > ?",
    )
    .bind(user.id)
    .bind(now - 3600)
    .fetch_one(&state.db)
    .await
    .map_err(|_| ApiError::internal())?;
    if open_recent >= SUPPORT_MAX_OPEN_PER_HOUR {
        return Err(ApiError::new(
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limited",
            "You have several open support messages already — please wait a bit before sending another.",
        ));
    }

    let id: i64 = sqlx::query_scalar(
        "INSERT INTO support_messages (user_id, subject, body, status, created_at, updated_at)
         VALUES (?, ?, ?, 'open', ?, ?) RETURNING id",
    )
    .bind(user.id)
    .bind(subject)
    .bind(text)
    .bind(now)
    .bind(now)
    .fetch_one(&state.db)
    .await
    .map_err(|_| ApiError::internal())?;
    Ok(Json(json!({ "status": "ok", "id": id })))
}

async fn my_support(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Json<Value>, ApiError> {
    let rows: Vec<(i64, String, String, String, Option<String>, i64)> = sqlx::query_as(
        "SELECT id, subject, body, status, admin_note, created_at
         FROM support_messages WHERE user_id = ? ORDER BY created_at DESC LIMIT 50",
    )
    .bind(user.id)
    .fetch_all(&state.db)
    .await
    .map_err(|_| ApiError::internal())?;
    let messages = rows
        .into_iter()
        .map(|(id, subject, body, status, admin_note, created_at)| {
            json!({ "id": id, "subject": subject, "body": body, "status": status, "admin_note": admin_note, "created_at": created_at })
        })
        .collect::<Vec<_>>();
    Ok(Json(json!({ "messages": messages })))
}

#[derive(Deserialize)]
struct ResolveSupportReq {
    status: String,
    #[serde(default)]
    admin_note: Option<String>,
}

async fn resolve_support(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    axum::extract::Path(id): axum::extract::Path<i64>,
    Json(body): Json<ResolveSupportReq>,
) -> Result<Json<Value>, ApiError> {
    require_admin(user.role.as_str())?;
    if body.status != "resolved" && body.status != "dismissed" && body.status != "open" {
        return Err(ApiError::bad_request(
            "status must be open|resolved|dismissed",
        ));
    }
    let now = unixepoch();
    let result = sqlx::query(
        "UPDATE support_messages SET status = ?, admin_note = COALESCE(?, admin_note), updated_at = ? WHERE id = ?",
    )
    .bind(&body.status)
    .bind(body.admin_note.as_deref().map(str::trim).filter(|s| !s.is_empty()))
    .bind(now)
    .bind(id)
    .execute(&state.db)
    .await
    .map_err(|_| ApiError::internal())?;
    if result.rows_affected() == 0 {
        return Err(ApiError::new(
            StatusCode::NOT_FOUND,
            "not_found",
            "no such support message",
        ));
    }
    Ok(Json(json!({ "status": "ok" })))
}

/// An admin-inbox row: (id, user_id, subject, username, body, status, admin_note, created_at).
type SupportRow = (
    i64,
    i64,
    String,
    Option<String>,
    String,
    String,
    Option<String>,
    i64,
);

async fn list_support(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    axum::extract::Query(q): axum::extract::Query<SupportListQuery>,
) -> Result<Json<Value>, ApiError> {
    require_admin(user.role.as_str())?;
    let status = q.status.as_deref().unwrap_or("open");
    let rows: Vec<SupportRow> = sqlx::query_as(
        "SELECT s.id, s.user_id, s.subject, u.username, s.body, s.status, s.admin_note, s.created_at
         FROM support_messages s JOIN users u ON u.id = s.user_id
         WHERE s.status = ?
         ORDER BY s.created_at DESC LIMIT 200",
    )
    .bind(status)
    .fetch_all(&state.db)
    .await
    .map_err(|_| ApiError::internal())?;
    let messages = rows
        .into_iter()
        .map(
            |(id, user_id, subject, username, body, status, admin_note, created_at)| {
                json!({
                    "id": id, "user_id": user_id, "username": username,
                    "subject": subject, "body": body, "status": status,
                    "admin_note": admin_note, "created_at": created_at,
                })
            },
        )
        .collect::<Vec<_>>();
    Ok(Json(json!({ "messages": messages })))
}

#[derive(serde::Deserialize)]
struct SupportListQuery {
    #[serde(default)]
    status: Option<String>,
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

fn require_admin(role: &str) -> Result<(), ApiError> {
    if role == "admin" || role == "owner" {
        Ok(())
    } else {
        Err(ApiError::forbidden("administrator access required"))
    }
}

fn unixepoch() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Speech-to-text (composer mic button)
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct TranscribeReq {
    /// Base64-encoded audio bytes.
    audio: AudioUpload,
    #[serde(default)]
    language: Option<String>,
    #[serde(default)]
    prompt: Option<String>,
}

#[derive(Deserialize)]
struct AudioUpload {
    data: String,
    mime: String,
    #[serde(default)]
    name: Option<String>,
}

/// Transcribe a base64 audio clip through the configured speech-to-text model.
/// The bytes live in RAM for the duration of the request only (like chat
/// attachments — never persisted, never logged).
async fn transcribe(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(body): Json<TranscribeReq>,
) -> Result<Json<Value>, ApiError> {
    use base64::Engine as _;
    // Strip any codec/parameter suffix (MediaRecorder emits e.g.
    // "audio/webm;codecs=opus") before matching the bare type.
    let mime = body.audio.mime.to_ascii_lowercase();
    let base = mime.split(';').next().unwrap_or("").trim().to_string();
    let allowed = base.starts_with("audio/")
        && [
            "audio/mpeg",
            "audio/mp3",
            "audio/wav",
            "audio/x-wav",
            "audio/wave",
            "audio/ogg",
            "audio/webm",
            "audio/mp4",
            "audio/m4a",
            "audio/x-m4a",
            "audio/flac",
            "audio/x-flac",
        ]
        .contains(&base.as_str());
    if !allowed {
        return Err(ApiError::bad_request(format!(
            "unsupported audio type '{base}' — use a recording (webm/mp4/ogg/m4a/mp3/wav/flac)"
        )));
    }
    const MAX_AUDIO_BYTES: usize = 25 * 1024 * 1024; // Whisper-style limit
                                                     // Reject an over-large clip from its ENCODED length before allocating the
                                                     // decoded buffer (base64 is ~4/3 the size). This bounds peak memory even
                                                     // under a burst of simultaneous requests.
    let max_b64 = MAX_AUDIO_BYTES.saturating_mul(4) / 3 + 8;
    if body.audio.data.len() > max_b64 {
        return Err(ApiError::bad_request(
            "the recording is too large (max 25 MB)",
        ));
    }
    // Bound concurrent in-memory audio decodes/transcriptions so aggregate memory
    // stays limited on the VM (shares the same semaphore as chat uploads).
    let _permit = state
        .uploads
        .acquire()
        .await
        .map_err(|_| ApiError::internal())?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(body.audio.data.as_bytes())
        .map_err(|_| ApiError::bad_request("the audio payload is not valid base64"))?;
    if bytes.is_empty() {
        return Err(ApiError::bad_request("the audio payload is empty"));
    }
    if bytes.len() > MAX_AUDIO_BYTES {
        return Err(ApiError::bad_request(
            "the recording is too large (max 25 MB)",
        ));
    }
    let attachment = crate::chat::stream::GenerateAttachment {
        id: "audio-transcription".to_string(),
        name: body.audio.name.unwrap_or_else(|| "recording".to_string()),
        mime: base,
        bytes: bytes.to_vec(),
    };
    let text = crate::tools::definitions::transcribe_audio::transcribe_audio_bytes(
        &state.db,
        &state.config,
        user.id,
        &attachment,
        body.prompt,
        body.language,
    )
    .await
    .map_err(|e| {
        // Surface tool errors with their own codes so the client can show
        // "not configured" vs "provider failed" distinctly.
        if e.code == "unavailable" {
            ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "unavailable", e.message)
        } else {
            ApiError::new(StatusCode::BAD_GATEWAY, "transcribe_failed", e.message)
        }
    })?;
    Ok(Json(json!({ "text": text })))
}
