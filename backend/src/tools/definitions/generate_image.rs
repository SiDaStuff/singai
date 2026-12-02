//! Image generation tool.
//!
//! Creates an image via a configured image-generation model. The model is a
//! regular catalog entry with `endpoint_operation = 'image_generation'` (e.g.
//! `logfare` / `other-flow2`). The generation request goes to the provider's
//! OpenAI-compatible `/images/generations` endpoint using the provider's
//! configured base URL + API key (kept server-side). No image bytes are ever
//! persisted by Sing AI — generated images are returned to the client and held
//! in memory only.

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
        params::string(
            "prompt",
            "a detailed description of the image to generate",
            true,
        ),
        params::string("size", "optional size hint, e.g. '1024x1024'", false),
        params::integer("count", "number of images (1-4)", false, 1),
    ];
    reg.register(ToolExecution {
        id: "generate_image",
        display_name: "Generate image",
        description: "Create an image with a configured image-generation model.",
        params: p,
        timeout: std::time::Duration::from_secs(180),
        run: |ctx: &ToolContext, args: Value| {
            let db = ctx.db.clone();
            let config = ctx.config.clone();
            let user_id = ctx.user_id;
            Box::pin(async move { run_generate(&db, &config, user_id, args).await })
        },
    });
}

/// Resolve the user's enabled, granted image-generation model, then call the
/// provider. Never persists bytes; returns image reference(s) to the caller.
async fn run_generate(
    db: &SqlitePool,
    config: &std::sync::Arc<Config>,
    user_id: i64,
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
    let count = args["count"].as_i64().unwrap_or(1).clamp(1, 4) as u32;
    let size = args["size"]
        .as_str()
        .and_then(|s| (!s.is_empty()).then(|| s.to_string()));

    // Resolve the image-generation model — capability-aware: it must genuinely
    // support text-to-image (generation), honoring the admin `image_generation_model`
    // override when set.
    let model = resolve_model_for(
        db,
        config,
        user_id,
        "text_to_image",
        &["text_to_image", "image_generation"],
    )
    .await?;

    let client = media_client()?;

    let mut body = serde_json::json!({
        "model": model.model_id,
        "prompt": prompt,
        "n": count,
        // Ask for inline base64: providers that honor this return self-contained
        // image data, avoiding a second authenticated download of a (often
        // short-lived) URL. Providers that ignore it still return `url`.
        "response_format": "b64_json",
    });
    if let Some(s) = size {
        body["size"] = json!(s);
    }

    let resp = client
        .post(model.operation_url("text_to_image"))
        .bearer_auth(&model.api_key)
        .json(&body)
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
            "Image generation",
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
    // Content-free diagnostics: what SHAPE did the provider return? (keys only)
    tracing::debug!(
        has_url = payload.pointer("/data/0/url").is_some(),
        has_b64 = payload.pointer("/data/0/b64_json").is_some(),
        output_format = payload
            .get("output_format")
            .and_then(|v| v.as_str())
            .unwrap_or("-"),
        "image provider response shape"
    );

    // Extract generated images (either b64 JSON or URL), then INLINE any URL
    // refs: the provider's image URLs need its Bearer key, which the browser
    // cannot send, so the backend downloads the bytes and ships base64.
    let images = extract_images_with_base(&payload, Some(&model.base_url));
    let images = inline_image_urls(&client, images, &model.api_key, &model.base_url).await?;

    if images.is_empty() {
        return Err(ToolError::failure("Image provider returned no images."));
    }

    // In-memory only: we never persist the image. Return the references so the
    // model/UI can display or download them for this session.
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
    use axum::routing::post;
    use axum::{Json, Router};

    #[tokio::test]
    async fn generate_image_calls_openai_images_endpoint_with_flux_model() {
        use base64::Engine as _;
        // A 1x1 PNG to serve as the provider image.
        let png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
        let png_bytes = base64::engine::general_purpose::STANDARD
            .decode(png_b64)
            .unwrap();
        // Bind first so the mock knows its own address (the returned URL points
        // at this server, exercising the URL→inline download path end-to-end).
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://{addr}");
        let base = format!("{origin}/v1");
        let base_for_mock = origin.clone();
        let app = Router::new()
            .route(
                "/v1/images/generations",
                post(move |body: Json<Value>| {
                    let url = format!("{base_for_mock}/gen1.png");
                    async move {
                        assert_eq!(body.0["model"], "other-flow2");
                        assert_eq!(body.0["prompt"], "a red panda");
                        assert_eq!(body.0["n"], 1);
                        assert_eq!(body.0["size"], "512x512");
                        assert_eq!(body.0["response_format"], "b64_json");
                        Json(json!({ "data": [{ "url": url }] }))
                    }
                }),
            )
            .route(
                "/gen1.png",
                axum::routing::get(move || {
                    let bytes = png_bytes.clone();
                    async move { ([(axum::http::header::CONTENT_TYPE, "image/png")], bytes) }
                }),
            );
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        // DB with an enabled + granted image model.
        let db = crate::database::init("sqlite::memory:").await.unwrap();
        crate::database::run_migrations(&db).await.unwrap();
        let uid = sqlx::query_scalar::<_, i64>(
            "INSERT INTO users (email, password_hash) VALUES ('img@sing.ai','x') RETURNING id",
        )
        .fetch_one(&db)
        .await
        .unwrap();
        let img_model: i64 = sqlx::query_scalar(
            "SELECT id FROM models WHERE provider='logfare' AND model_identifier='other-flow2'",
        )
        .fetch_one(&db)
        .await
        .unwrap();
        sqlx::query("INSERT OR IGNORE INTO user_model_access (user_id, model_id) VALUES (?, ?)")
            .bind(uid)
            .bind(img_model)
            .execute(&db)
            .await
            .unwrap();

        crate::tools::definitions::image_common::seed_test_endpoint(&db, &base, "sk-test").await;
        let mut cfg = Config::load();
        cfg.credential_master_key = Some([7u8; 32]);
        let config = std::sync::Arc::new(cfg);

        let out = run_generate(
            &db,
            &config,
            uid,
            json!({"prompt": "a red panda", "count": 1, "size": "512x512"}),
        )
        .await
        .unwrap();
        assert_eq!(out["status"], "ok");
        // The URL was downloaded server-side and inlined as base64 + mime.
        assert_eq!(out["images"][0]["b64_json"], png_b64);
        assert_eq!(out["images"][0]["mime"], "image/png");
    }

    #[tokio::test]
    async fn generate_image_rejects_no_configured_model() {
        let db = crate::database::init("sqlite::memory:").await.unwrap();
        crate::database::run_migrations(&db).await.unwrap();
        let uid = sqlx::query_scalar::<_, i64>(
            "INSERT INTO users (email, password_hash) VALUES ('nobody@sing.ai','x') RETURNING id",
        )
        .fetch_one(&db)
        .await
        .unwrap();
        // Disable the image model + clear grants for this user so no model resolves.
        sqlx::query("UPDATE models SET enabled = 0 WHERE endpoint_operation = 'image_generation'")
            .execute(&db)
            .await
            .unwrap();
        let mut cfg = Config::load();
        cfg.logfare.api_key = Some("sk-test".into());
        let config = std::sync::Arc::new(cfg);
        let err = run_generate(&db, &config, uid, json!({"prompt": "a cat"}))
            .await
            .unwrap_err();
        assert!(err
            .message
            .to_lowercase()
            .contains("no text_to_image model"));
    }
}
