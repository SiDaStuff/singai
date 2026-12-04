//! Image editing tool — edits an attached image in memory via the provider's
//! `/images/edits` endpoint. The source image is this turn's attachment (RAM,
//! never persisted). Uses the configured image-editing/generation model.

use serde_json::{json, Value};
use sqlx::SqlitePool;

use super::image_common::{
    image_provider_http_error, inline_image_urls, media_client, resolve_model_for,
};
use super::params;
use crate::config::Config;
use crate::tools::errors::ToolError;
use crate::tools::registry::{ToolContext, ToolExecution, ToolRegistry};

pub fn register(reg: &mut ToolRegistry) {
    let p = vec![
        params::string(
            "prompt",
            "the edit instruction applied to the attached image",
            true,
        ),
        params::string("size", "optional size hint, e.g. '1024x1024'", false),
        params::string(
            "attachment_id",
            "which attached image to edit (the id shown in the message's file list); omit to edit the most recent image",
            false,
        ),
    ];
    reg.register(ToolExecution {
        id: "image_edit",
        display_name: "Edit image",
        description:
            "Edit the image attached to THIS turn according to a text instruction, in memory. \
             Use this — NOT generate_image — whenever the user is refining or changing an image \
             that already exists in the conversation (\"give him a red collar\", \"make the sky \
             blue\", \"remove the hat\"). When an image is attached to the turn, that image is the \
             edit target: pass the change as `prompt` and the tool edits that exact image, \
             preserving everything you don't mention. Only call generate_image when there is NO \
             image to edit (a brand-new picture from scratch).",
        params: p,
        timeout: std::time::Duration::from_secs(180),
        run: |ctx: &ToolContext, args: Value| {
            let db = ctx.db.clone();
            let config = ctx.config.clone();
            let user_id = ctx.user_id;
            let attachments = ctx.turn_attachments.clone();
            Box::pin(async move { run_edit(&db, &config, user_id, attachments, args).await })
        },
    });
}

#[allow(clippy::too_many_arguments)]
async fn run_edit(
    db: &SqlitePool,
    config: &std::sync::Arc<Config>,
    user_id: i64,
    attachments: std::sync::Arc<Vec<crate::chat::stream::GenerateAttachment>>,
    args: Value,
) -> Result<Value, ToolError> {
    let prompt = args["prompt"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_string();
    if prompt.is_empty() {
        return Err(ToolError::validation("prompt is required"));
    }
    let size = args["size"]
        .as_str()
        .and_then(|s| (!s.is_empty()).then(|| s.to_string()));

    // The image to edit is this turn's attachment (in-memory). If the model named
    // a specific attachment_id, target that exact image; otherwise the first image.
    let wanted_id = args
        .get("attachment_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let image = attachments
        .iter()
        .find(|a| a.mime.starts_with("image/") && wanted_id.map(|id| a.id == id).unwrap_or(true))
        .ok_or_else(|| {
            ToolError::unavailable("No image is attached to edit. Attach an image and try again.")
        })?;

    // Resolve the editing model — capability-aware: it must genuinely support
    // image-to-image. Never silently falls back to a pure text-to-image model
    // (that would create a new image from text, not edit the existing one).
    let model = resolve_model_for(
        db,
        config,
        user_id,
        "image_to_image",
        &["image_to_image", "image_editing", "image_edit"],
    )
    .await?;

    let client = media_client()?;

    // Multipart: image + prompt + model (OpenAI-images-edits-compatible).
    let part = reqwest::multipart::Part::bytes(image.bytes.clone())
        .file_name(image.name.clone())
        .mime_str(&image.mime)
        .map_err(|_| ToolError::failure("invalid image payload"))?;
    let mut form = reqwest::multipart::Form::new()
        .text("model", model.model_id.clone())
        .text("prompt", prompt)
        .text("n", "1".to_string())
        .part("image", part);
    if let Some(s) = size {
        form = form.text("size", s);
    }

    let resp = client
        .post(model.operation_url("image_to_image"))
        .bearer_auth(&model.api_key)
        .multipart(form)
        .send()
        .await
        .map_err(|_| ToolError::unavailable("Image provider is unavailable."))?;

    let status = resp.status();
    let raw = resp
        .text()
        .await
        .map_err(|_| ToolError::failure("could not read the image provider response"))?;
    let payload: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
    if !status.is_success() {
        return Err(image_provider_http_error(
            "Image edit",
            status,
            &payload,
            &raw,
        ));
    }
    if payload.is_null() {
        return Err(ToolError::failure(
            "Image provider returned an invalid JSON response.",
        ));
    }

    let images = super::image_common::extract_images_with_base(&payload, Some(&model.base_url));
    let images = inline_image_urls(&client, images, &model.api_key, &model.base_url).await?;

    if images.is_empty() {
        return Err(ToolError::failure(
            "Image provider returned no edited image.",
        ));
    }

    if images.is_empty() {
        return Err(ToolError::failure(
            "Image provider returned no edited image.",
        ));
    }

    Ok(json!({
        "status": "ok",
        "model": model.display_name,
        "provider": model.provider,
        "images": images,
    }))
}

#[cfg(test)]
mod test_mocked_http {
    use super::*;
    use axum::body::Body;
    use axum::routing::post;
    use axum::Router;
    use http_body_util::BodyExt;

    #[tokio::test]
    async fn image_edit_posts_multipart_and_returns_edited_image() {
        use base64::Engine as _;
        let png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
        let png_bytes = base64::engine::general_purpose::STANDARD
            .decode(png_b64)
            .unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base = format!("http://{addr}");
        let app = Router::new()
            .route(
                "/v1/images/edits",
                post(|body: Body| async move {
                    let bytes = body.collect().await.unwrap().to_bytes();
                    assert!(!bytes.is_empty());
                    let body = String::from_utf8_lossy(&bytes);
                    assert!(body.contains("name=\"model\""));
                    assert!(body.contains("other-flow2"));
                    assert!(body.contains("name=\"prompt\""));
                    assert!(body.contains("make it sepia"));
                    assert!(body.contains("name=\"image\""));
                    axum::Json(json!({
                        "data": [{ "url": format!("{base}/edited1.png") }]
                    }))
                }),
            )
            .route(
                "/edited1.png",
                axum::routing::get(move || {
                    let bytes = png_bytes.clone();
                    async move { ([(axum::http::header::CONTENT_TYPE, "image/png")], bytes) }
                }),
            );
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let db = crate::database::init("sqlite::memory:").await.unwrap();
        crate::database::run_migrations(&db).await.unwrap();
        let uid = sqlx::query_scalar::<_, i64>(
            "INSERT INTO users (email, password_hash) VALUES ('edit@sing.ai','x') RETURNING id",
        )
        .fetch_one(&db)
        .await
        .unwrap();
        // Grant + enable a usable image model for this user.
        sqlx::query("UPDATE models SET enabled = 1 WHERE endpoint_operation = 'image_generation'")
            .execute(&db)
            .await
            .unwrap();
        let model_id: i64 =
            sqlx::query_scalar("SELECT id FROM models WHERE model_identifier='other-flow2'")
                .fetch_one(&db)
                .await
                .unwrap();
        sqlx::query("INSERT OR IGNORE INTO user_model_access (user_id, model_id) VALUES (?, ?)")
            .bind(uid)
            .bind(model_id)
            .execute(&db)
            .await
            .unwrap();

        crate::tools::definitions::image_common::seed_test_endpoint(
            &db,
            &format!("http://{addr}/v1"),
            "sk-test",
        )
        .await;
        let mut cfg = Config::load();
        cfg.credential_master_key = Some([7u8; 32]);
        let config = std::sync::Arc::new(cfg);

        // A 1x1 PNG-ish image attachment in memory.
        let img = crate::chat::stream::GenerateAttachment {
            id: "test-1".into(),
            name: "photo.png".into(),
            mime: "image/png".into(),
            bytes: vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a],
        };
        let attachments = std::sync::Arc::new(vec![img]);

        let out = run_edit(
            &db,
            &config,
            uid,
            attachments,
            json!({"prompt": "make it sepia"}),
        )
        .await
        .unwrap();
        assert_eq!(out["images"][0]["b64_json"], png_b64);
        assert_eq!(out["images"][0]["mime"], "image/png");
    }
}
