//! Audio transcription tool — transcribes an attached audio recording via the
//! provider's OpenAI-compatible `/v1/audio/transcriptions` endpoint (Whisper-
//! style multipart: `file` + `model` [+ `prompt`]). The recording is this turn's
//! in-memory attachment; nothing is persisted server-side.
//!
//! Resolution: the admin `audio_transcription_model` override
//! (`provider/identifier`) when set and granted, else the first granted+enabled
//! model whose `endpoint_operations` include `audio_transcription`.

use serde_json::{json, Value};
use sqlx::SqlitePool;

use super::image_common::{media_client, provider_error_message};
use super::params;
use crate::config::Config;
use crate::tools::errors::ToolError;
use crate::tools::registry::{ToolContext, ToolExecution, ToolRegistry};

const OP: &str = "audio_transcription";

pub fn register(reg: &mut ToolRegistry) {
    let p = vec![
        params::string(
            "prompt",
            "optional hint (names, terms, language) to guide the transcription",
            false,
        ),
        params::string(
            "language",
            "optional ISO-639-1 language code, e.g. 'en'",
            false,
        ),
    ];
    reg.register(ToolExecution {
        id: "transcribe_audio",
        display_name: "Transcribe audio",
        description: "Transcribe an attached audio recording to text (speech-to-text).",
        params: p,
        timeout: std::time::Duration::from_secs(180),
        run: |ctx: &ToolContext, args: Value| {
            let db = ctx.db.clone();
            let config = ctx.config.clone();
            let user_id = ctx.user_id;
            let attachments = ctx.turn_attachments.clone();
            Box::pin(async move { run_transcribe(&db, &config, user_id, attachments, args).await })
        },
    });
}

/// A resolved transcription model: the identifier sent to the provider plus the
/// endpoint coordinates (mirrors `ResolvedMediaModel` without image specifics).
pub struct ResolvedTranscription {
    pub model_id: String,
    pub base_url: String,
    pub api_key: String,
    pub operation_paths: std::collections::HashMap<String, String>,
}

pub async fn resolve_transcription_model(
    db: &SqlitePool,
    config: &std::sync::Arc<Config>,
    user_id: i64,
) -> Result<ResolvedTranscription, ToolError> {
    // Prefer the admin override when it resolves to a granted, enabled model.
    let configured: Option<String> =
        sqlx::query_scalar("SELECT value FROM app_config WHERE key = 'audio_transcription_model'")
            .fetch_optional(db)
            .await
            .ok()
            .flatten();

    let row: Option<(String, String)> = match configured.as_deref() {
        Some(cfg) => sqlx::query_as(
            // Available to the account if it is the default, explicitly granted,
            // OR on the Auto-approved list (auto list = app-wide for every user).
            "SELECT m.model_identifier, m.provider FROM models m
             WHERE m.enabled = 1
               AND (m.is_default = 1
                    OR EXISTS (SELECT 1 FROM user_model_access u
                               WHERE u.user_id = ? AND u.model_id = m.id)
                    OR EXISTS (SELECT 1 FROM auto_models am WHERE am.model_id = m.id))
               AND (m.provider || '/' || m.model_identifier = ?
                    OR m.model_identifier = ? OR m.display_name = ?)
             LIMIT 1",
        )
        .bind(user_id)
        .bind(cfg)
        .bind(cfg)
        .bind(cfg)
        .fetch_optional(db)
        .await
        .map_err(|_| ToolError::failure("database error"))?,
        None => None,
    };

    let row = match row {
        Some(r) => r,
        None => {
            let fetched: Vec<(String, String)> = sqlx::query_as(
                "SELECT m.model_identifier, m.provider FROM models m
                 WHERE m.enabled = 1
                   AND (m.is_default = 1
                        OR EXISTS (SELECT 1 FROM user_model_access u
                                   WHERE u.user_id = ? AND u.model_id = m.id)
                        OR EXISTS (SELECT 1 FROM auto_models am WHERE am.model_id = m.id))
                 ORDER BY m.sort_order LIMIT 50",
            )
            .bind(user_id)
            .fetch_all(db)
            .await
            .map_err(|_| ToolError::failure("database error"))?;
            // Check the operation list per row against audio_transcription.
            let mut found = None;
            for (ident, provider) in fetched {
                let ops: String = sqlx::query_scalar(
                    "SELECT COALESCE(endpoint_operations,'') FROM models
                     WHERE provider = ? AND model_identifier = ?",
                )
                .bind(&provider)
                .bind(&ident)
                .fetch_optional(db)
                .await
                .map_err(|_| ToolError::failure("database error"))?
                .unwrap_or_default();
                let supports = serde_json::from_str::<Vec<String>>(&ops)
                    .map(|v| v.iter().any(|x| x == OP))
                    .unwrap_or(false);
                if supports {
                    found = Some((ident, provider));
                    break;
                }
            }
            found.ok_or_else(|| {
                ToolError::unavailable(
                    "No speech-to-text model is available. An administrator must enable a model \
                     that supports 'audio_transcription' (Models → set its operations) and grant \
                     it to this account.",
                )
            })?
        }
    };

    let (model_id, provider) = row;
    let endpoint = crate::providers::endpoints::load_rows(db)
        .await
        .map_err(|_| ToolError::failure("database error"))?
        .into_iter()
        .find(|r| r.provider == provider && r.enabled != 0);
    let Some(endpoint) = endpoint else {
        return Err(ToolError::unavailable(format!(
            "The provider ({provider}) is not configured."
        )));
    };
    let key = match (
        endpoint.encrypted_credentials.as_deref(),
        config.credential_master_key,
    ) {
        (Some(enc), Some(k)) => crate::providers::credentials::decrypt(
            &crate::providers::credentials::CredentialCipherkey::from_key(k),
            enc,
        )
        .ok()
        .filter(|k| !k.trim().is_empty()),
        _ => None,
    };
    let Some(api_key) = key else {
        return Err(ToolError::unavailable(format!(
            "The provider ({provider}) has no API key stored."
        )));
    };
    Ok(ResolvedTranscription {
        model_id,
        base_url: endpoint.base_url.unwrap_or_default(),
        api_key,
        operation_paths: crate::providers::endpoints::parse_operation_paths(
            endpoint.operation_paths.as_deref(),
        ),
    })
}

/// Transcribe one in-memory audio attachment through the configured provider.
/// Shared by the `transcribe_audio` tool (model-driven) and the
/// `POST /api/audio/transcriptions` route (mic button in the composer).
pub async fn transcribe_audio_bytes(
    db: &SqlitePool,
    config: &std::sync::Arc<Config>,
    user_id: i64,
    audio: &crate::chat::stream::GenerateAttachment,
    prompt: Option<String>,
    language: Option<String>,
) -> Result<String, ToolError> {
    // Reject near-empty / very-short recordings BEFORE calling the provider: a
    // <0.3s (a few KB at typical opus/webm bitrates) or near-silent clip makes
    // Whisper-style models hallucinate a single common word ("you", "thank you",
    // "bye"). Surfacing a clear "too short" message is far better than silently
    // inserting a fabricated word. ~6 KB is roughly 0.3–0.5s of audio.
    const MIN_AUDIO_BYTES: usize = 6_000;
    if audio.bytes.len() < MIN_AUDIO_BYTES {
        return Err(ToolError::failure(
            "The recording was too short to transcribe. Hold the mic button and speak for \
             at least a second, then stop.",
        ));
    }

    let model = resolve_transcription_model(db, config, user_id).await?;
    let client = media_client()?;

    let path = crate::providers::endpoints::operation_path(&model.operation_paths, OP);
    let url = format!("{}{}", model.base_url.trim_end_matches('/'), path);

    let part = reqwest::multipart::Part::bytes(audio.bytes.clone())
        .file_name(audio.name.clone())
        .mime_str(&audio.mime)
        .map_err(|_| ToolError::failure("invalid audio payload"))?;
    let mut form = reqwest::multipart::Form::new()
        .text("model", model.model_id.clone())
        .part("file", part);
    if let Some(p) = prompt.filter(|s| !s.trim().is_empty()) {
        form = form.text("prompt", p.trim().to_string());
    }
    if let Some(l) = language.filter(|s| !s.trim().is_empty()) {
        form = form.text("language", l.trim().to_string());
    }

    let resp = client
        .post(&url)
        .bearer_auth(&model.api_key)
        .multipart(form)
        .send()
        .await
        .map_err(|_| ToolError::unavailable("The transcription service is unavailable."))?;

    let status = resp.status();
    // Read the RAW body first so a non-JSON provider error is preserved verbatim.
    let raw = resp.text().await.unwrap_or_default();
    let payload: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
    if !status.is_success() {
        let msg = if payload.is_null() && !raw.trim().is_empty() {
            // Non-JSON error body: pass the exact text through.
            raw.trim().to_string()
        } else {
            provider_error_message(&payload, "transcription provider error")
        };
        return Err(ToolError::failure(format!(
            "Audio transcription failed (http {}): {msg}",
            status.as_u16()
        )));
    }

    let text = payload
        .get("text")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    if text.is_empty() {
        return Err(ToolError::failure(format!(
            "The transcription service returned no text for this recording (http {status}; body: {}).",
            crate::tools::errors::truncate_chars(&raw, 500)
        )));
    }
    Ok(text)
}

async fn run_transcribe(
    db: &SqlitePool,
    config: &std::sync::Arc<Config>,
    user_id: i64,
    attachments: std::sync::Arc<Vec<crate::chat::stream::GenerateAttachment>>,
    args: Value,
) -> Result<Value, ToolError> {
    // The audio to transcribe is this turn's attachment (in-memory).
    let audio = attachments
        .iter()
        .find(|a| a.mime.starts_with("audio/"))
        .ok_or_else(|| {
            ToolError::unavailable("No audio is attached. Record or attach an audio file first.")
        })?;

    let text = transcribe_audio_bytes(
        db,
        config,
        user_id,
        audio,
        args["prompt"].as_str().map(str::to_string),
        args["language"].as_str().map(str::to_string),
    )
    .await?;

    Ok(json!({
        "status": "ok",
        "text": text,
    }))
}

#[cfg(test)]
mod test_mocked_http {
    use super::*;

    #[tokio::test]
    async fn transcribe_requires_an_attached_audio() {
        let db = crate::database::init("sqlite::memory:").await.unwrap();
        crate::database::run_migrations(&db).await.unwrap();
        let uid = sqlx::query_scalar::<_, i64>(
            "INSERT INTO users (email, password_hash) VALUES ('t@sing.ai','x') RETURNING id",
        )
        .fetch_one(&db)
        .await
        .unwrap();
        let mut cfg = Config::load();
        cfg.credential_master_key = Some(rand::Rng::gen(&mut rand::rngs::OsRng));
        let config = std::sync::Arc::new(cfg);
        let out = run_transcribe(&db, &config, uid, std::sync::Arc::new(vec![]), json!({})).await;
        assert!(out.is_err());
        let err = out.unwrap_err();
        assert!(err.message.contains("No audio is attached"));
    }

    #[tokio::test]
    async fn provider_error_text_is_passed_through_verbatim() {
        // A mock provider that 400s with a NON-standard error body (plain text).
        let app = axum::Router::new().route(
            "/audio/transcriptions",
            axum::routing::post(|| async {
                (
                    axum::http::StatusCode::BAD_REQUEST,
                    "Unsupported audio codec: opus@48000 is not allowed by policy xyz-123",
                )
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let db = crate::database::init("sqlite::memory:").await.unwrap();
        crate::database::run_migrations(&db).await.unwrap();
        let uid = sqlx::query_scalar::<_, i64>(
            "INSERT INTO users (email, password_hash) VALUES ('tp@sing.ai','x') RETURNING id",
        )
        .fetch_one(&db)
        .await
        .unwrap();
        // Register a transcription-capable model + endpoint on the mock server.
        sqlx::query(
            "INSERT INTO models (provider, model_identifier, display_name, enabled, capabilities,
                endpoint_operation, endpoint_operations, input_modalities, output_modalities,
                supports_streaming, supports_tools, is_default, sort_order, created_at, updated_at)
             VALUES ('logfare','whisper-x','Whisper',1,'audio_transcription','audio_transcription',
                '[\"audio_transcription\"]','[\"text\"]','[\"text\"]',0,0,0,1,0,0)",
        )
        .execute(&db)
        .await
        .unwrap();
        let mid: i64 =
            sqlx::query_scalar("SELECT id FROM models WHERE model_identifier='whisper-x'")
                .fetch_one(&db)
                .await
                .unwrap();
        sqlx::query("INSERT OR IGNORE INTO user_model_access (user_id, model_id) VALUES (?,?)")
            .bind(uid)
            .bind(mid)
            .execute(&db)
            .await
            .unwrap();
        let master_key = crate::tools::definitions::image_common::seed_test_endpoint(
            &db,
            &format!("http://{addr}"),
            "sk-test",
        )
        .await;

        let mut cfg = Config::load();
        cfg.credential_master_key = Some(master_key);
        let config = std::sync::Arc::new(cfg);
        let audio = crate::chat::stream::GenerateAttachment {
            id: "test-1".into(),
            name: "a.webm".into(),
            mime: "audio/webm".into(),
            // Above the min-length guard (a sub-second clip is rejected before
            // reaching the provider), so this exercises the provider path.
            bytes: vec![1u8; 8000],
        };
        let err = transcribe_audio_bytes(&db, &config, uid, &audio, None, None)
            .await
            .unwrap_err();
        // The provider's exact text (non-standard, non-JSON body) must survive.
        assert!(
            err.message
                .contains("Unsupported audio codec: opus@48000 is not allowed by policy xyz-123"),
            "provider error must pass through verbatim; got: {}",
            err.message
        );
    }
}
