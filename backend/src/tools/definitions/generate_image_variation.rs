//! `generate_image_variation` — generate variations of an existing image.
//!
//! Uses the current turn's actually-attached image (in-memory bytes) and a
//! variation-capable model. The provider endpoint is `/images/variations`
//! (OpenAI-compatible). The original image is never modified — a NEW variation is
//! created. If no variance-capable model exists, this errors clearly instead of
//! silently generating a fresh unrelated image.

use serde_json::{json, Value};
use sqlx::SqlitePool;

use super::image_common::{
    extract_images_with_base, image_provider_http_error, inline_image_urls, media_client,
    resolve_model_for,
};
use super::params;
use crate::config::Config;
use crate::tools::errors::ToolError;
use crate::tools::registry::{ToolContext, ToolExecution, ToolRegistry};

pub fn register(reg: &mut ToolRegistry) {
    let p = vec![
        params::string("prompt", "optional variation prompt (what to vary)", false),
        params::integer("count", "number of variations (1-4)", false, 1),
    ];
    reg.register(ToolExecution {
        id: "generate_image_variation",
        display_name: "Image variation",
        description: "Create variations of the attached image with an image-variation model, keeping the original unchanged.",
        params: p,
        timeout: std::time::Duration::from_secs(180),
        run: |ctx: &ToolContext, args: Value| {
            let db = ctx.db.clone();
            let config = ctx.config.clone();
            let user_id = ctx.user_id;
            let attachments = ctx.turn_attachments.clone();
            Box::pin(async move { run_variation(&db, &config, user_id, attachments, args).await })
        },
    });
}

#[allow(clippy::too_many_arguments)]
async fn run_variation(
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
    let count = args["count"].as_i64().unwrap_or(1).clamp(1, 4) as u32;

    // The source image is the turn's actually-attached image; we never invent one.
    let image = attachments
        .iter()
        .find(|a| a.mime.starts_with("image/") && a.mime != "image/svg+xml")
        .ok_or_else(|| {
            ToolError::unavailable("No image is attached to vary. Attach an image and try again.")
        })?;

    // Capability-aware: require a variation-capable model (not just any image gen).
    let model = resolve_model_for(
        db,
        config,
        user_id,
        "image_variation",
        &["image_variation", "image_variations"],
    )
    .await?;

    let client = media_client()?;
    // Multipart: image + prompt (optional) + model (+ n).
    let part = reqwest::multipart::Part::bytes(image.bytes.clone())
        .file_name(image.name.clone())
        .mime_str(&image.mime)
        .map_err(|_| ToolError::failure("invalid image payload"))?;
    let mut form = reqwest::multipart::Form::new()
        .text("model", model.model_id.clone())
        .text("n", count.to_string())
        .part("image", part);
    if !prompt.is_empty() {
        form = form.text("prompt", prompt);
    }

    let resp = client
        .post(model.operation_url("image_variation"))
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
            "Image variation",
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

    let images = extract_images_with_base(&payload, Some(&model.base_url));
    let images = inline_image_urls(&client, images, &model.api_key, &model.base_url).await?;
    if images.is_empty() {
        return Err(ToolError::failure("Image provider returned no variations."));
    }

    Ok(json!({
        "status": "ok",
        "model": model.display_name,
        "provider": model.provider,
        "variation_of": image.name,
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
    async fn generate_image_variation_posts_original_image_and_returns_new_variation() {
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
                "/images/variations",
                post(|body: Body| async move {
                    let bytes = body.collect().await.unwrap().to_bytes();
                    assert!(!bytes.is_empty(), "variation must post the source image");
                    axum::Json(json!({ "data": [{ "url": format!("{base}/var1.png") }] }))
                }),
            )
            .route(
                "/var1.png",
                axum::routing::get(move || {
                    let bytes = png_bytes.clone();
                    async move { ([(axum::http::header::CONTENT_TYPE, "image/png")], bytes) }
                }),
            );
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let db = crate::database::init("sqlite::memory:").await.unwrap();
        crate::database::run_migrations(&db).await.unwrap();
        let uid = sqlx::query_scalar::<_, i64>(
            "INSERT INTO users (email, password_hash) VALUES ('var@sing.ai','x') RETURNING id",
        )
        .fetch_one(&db)
        .await
        .unwrap();
        // Mark other-flow2 as variation-capable + grant it.
        sqlx::query("UPDATE models SET enabled=1, endpoint_operations='[\"image_variation\"]' WHERE model_identifier='other-flow2'")
            .execute(&db).await.unwrap();
        let mid: i64 =
            sqlx::query_scalar("SELECT id FROM models WHERE model_identifier='other-flow2'")
                .fetch_one(&db)
                .await
                .unwrap();
        sqlx::query("INSERT OR IGNORE INTO user_model_access (user_id, model_id) VALUES (?,?)")
            .bind(uid)
            .bind(mid)
            .execute(&db)
            .await
            .unwrap();

        crate::tools::definitions::image_common::seed_test_endpoint(
            &db,
            &format!("http://{addr}"),
            "sk-test",
        )
        .await;
        let mut cfg = Config::load();
        cfg.credential_master_key = Some([7u8; 32]);
        let config = std::sync::Arc::new(cfg);

        let img = crate::chat::stream::GenerateAttachment {
            id: "test-1".into(),
            name: "base.png".into(),
            mime: "image/png".into(),
            bytes: vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a],
        };
        let out = run_variation(
            &db,
            &config,
            uid,
            std::sync::Arc::new(vec![img]),
            json!({"count": 1}),
        )
        .await
        .unwrap();
        assert_eq!(out["status"], "ok");
        assert_eq!(out["images"][0]["b64_json"], png_b64);
        assert_eq!(out["images"][0]["mime"], "image/png");
    }

    #[tokio::test]
    async fn generate_image_variation_requires_an_attached_image() {
        let db = crate::database::init("sqlite::memory:").await.unwrap();
        crate::database::run_migrations(&db).await.unwrap();
        let uid = sqlx::query_scalar::<_, i64>(
            "INSERT INTO users (email, password_hash) VALUES ('novar@sing.ai','x') RETURNING id",
        )
        .fetch_one(&db)
        .await
        .unwrap();
        let mut cfg = Config::load();
        cfg.logfare.api_key = Some("sk-test".into());
        let config = std::sync::Arc::new(cfg);
        let err = run_variation(&db, &config, uid, std::sync::Arc::new(vec![]), json!({}))
            .await
            .unwrap_err();
        assert!(err.message.to_lowercase().contains("no image is attached"));
    }
}
