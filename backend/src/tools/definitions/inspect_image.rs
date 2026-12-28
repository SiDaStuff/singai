//! `inspect_image` — vision-based visual verification.
//!
//! Receives the current turn's actually-attached image bytes and asks a
//! vision-capable model (via the provider chat-completions endpoint, image passed
//! as a data-URL content part) to describe/verify it. It NEVER pretends to inspect
//! an image it did not receive: the tool errors ("no image attached") if the turn
//! carries no image. Results are returned to the orchestrating assistant so it can
//! report what is/isn't present or what changed — grounded in real inspection.

use base64::Engine;
use serde_json::{json, Value};
use sqlx::SqlitePool;

use super::image_common::{media_client, provider_error_message, resolve_model_for};
use super::params;
use crate::config::Config;
use crate::tools::errors::ToolError;
use crate::tools::registry::{ToolContext, ToolExecution, ToolRegistry};

pub fn register(reg: &mut ToolRegistry) {
    let p =
        vec![
        params::string("question", "what to check or describe about the image", false),
        params::string(
            "against",
            "optional context to verify against (e.g. the requested edit / reference description)",
            false,
        ),
    ];
    reg.register(ToolExecution {
        id: "inspect_image",
        display_name: "Inspect image",
        description: "Visually inspect the attached image with a vision model: describe contents, check whether requested elements are present, spot artifacts.",
        params: p,
        timeout: std::time::Duration::from_secs(120),
        run: |ctx: &ToolContext, args: Value| {
            let db = ctx.db.clone();
            let config = ctx.config.clone();
            let user_id = ctx.user_id;
            let attachments = ctx.turn_attachments.clone();
            Box::pin(async move { run_inspect(&db, &config, user_id, attachments, args).await })
        },
    });
}

#[allow(clippy::too_many_arguments)]
async fn run_inspect(
    db: &SqlitePool,
    config: &std::sync::Arc<Config>,
    user_id: i64,
    attachments: std::sync::Arc<Vec<crate::chat::stream::GenerateAttachment>>,
    args: Value,
) -> Result<Value, ToolError> {
    let question = args["question"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_string();
    let against = args["against"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_string();

    // The image we are inspecting is THIS turn's actually-attached image. If none,
    // we must report that rather than pretend to inspect something we don't have.
    let image = attachments
        .iter()
        .find(|a| a.mime.starts_with("image/") && a.mime != "image/svg+xml")
        .ok_or_else(|| {
            ToolError::unavailable(
                "No image is attached to inspect. Attach an image first, then ask to inspect it.",
            )
        })?;

    // Resolve a vision / image-understanding model (never silently fall back to a
    // non-vision model — validation below is authoritative).
    let model = resolve_model_for(
        db,
        config,
        user_id,
        "vision",
        &["vision", "image_understanding", "image_to_text"],
    )
    .await?;

    // Build the message: system + user content as a content array with the image.
    let b64 = base64::engine::general_purpose::STANDARD.encode(&image.bytes);
    let data_url = format!("data:{};base64,{}", image.mime, b64);
    let user_text = match (question.is_empty(), against.is_empty()) {
        (true, _) => "Describe the contents of this image in detail. Note any visible text, objects, layout, colors and any obvious artifacts or issues.".to_string(),
        (false, false) => format!("Question: {question}\nContext this should be checked against: {against}\nProvide a factual, grounded answer based only on what is actually visible in the image."),
        (false, true) => format!("Question: {question}\nProvide a factual, grounded answer based only on what is actually visible in the image."),
    };
    let body = json!({
        "model": model.model_id,
        "max_tokens": 900,
        "messages": [
            {"role": "system", "content": "You are a careful visual verifier. Only report what is actually visible in the image you receive. Distinguish 'image received and inspected' from anything you cannot confirm. Never claim text, objects or background elements are present unless you can see them."},
            {"role": "user", "content": [
                {"type": "text", "text": user_text},
                {"type": "image_url", "image_url": {"url": data_url}}
            ]}
        ]
    });

    let client = media_client()?;
    let resp = client
        .post(model.operation_url("vision"))
        .bearer_auth(&model.api_key)
        .json(&body)
        .send()
        .await
        .map_err(|_| ToolError::unavailable("Vision provider is unavailable."))?;

    let status = resp.status();
    let payload: Value = resp.json().await.unwrap_or(Value::Null);
    if !status.is_success() {
        return Err(ToolError::failure(format!(
            "Image inspection failed (http {}): {}",
            status.as_u16(),
            provider_error_message(&payload, "vision provider error")
        )));
    }

    let text = payload
        .pointer("/choices/0/message/content")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    if text.is_empty() {
        return Err(ToolError::failure(
            "Vision model returned no inspection text.",
        ));
    }

    // Clearly distinguish what happened (generation vs inspection are separate).
    Ok(json!({
        "status": "ok",
        "inspected": true,
        "received_image": true,
        "model": model.display_name,
        "content": text,
    }))
}

#[cfg(test)]
mod test_mocked_http {
    use super::*;
    use axum::routing::post;
    use axum::{Json, Router};

    #[tokio::test]
    async fn inspect_image_sends_actual_image_to_vision_model_and_returns_grounded_analysis() {
        let app = Router::new().route(
            "/chat/completions",
            post(|body: Json<Value>| async move {
                // The image must actually reach the provider as a content part.
                let msg = &body.0["messages"][1];
                let content = &msg["content"];
                assert!(content.is_array());
                let has_image_part = content
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|p| p["type"] == "image_url");
                assert!(has_image_part, "vision request must include the image");
                Json(json!({ "choices": [{ "message": { "content": "The image contains a blue shirt and no visible text." } }] }))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let db = crate::database::init("sqlite::memory:").await.unwrap();
        crate::database::run_migrations(&db).await.unwrap();
        let uid = sqlx::query_scalar::<_, i64>(
            "INSERT INTO users (email, password_hash) VALUES ('insp@sing.ai','x') RETURNING id",
        )
        .fetch_one(&db)
        .await
        .unwrap();
        // Make a model vision-capable + granted so the resolver finds one.
        sqlx::query("UPDATE models SET enabled = 1, endpoint_operations = '[\"vision\"]' WHERE model_identifier = 'other-flow2'")
            .execute(&db).await.unwrap();
        let vid: i64 =
            sqlx::query_scalar("SELECT id FROM models WHERE model_identifier = 'other-flow2'")
                .fetch_one(&db)
                .await
                .unwrap();
        sqlx::query("INSERT OR IGNORE INTO user_model_access (user_id, model_id) VALUES (?,?)")
            .bind(uid)
            .bind(vid)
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

        let img = crate::chat::stream::GenerateAttachment {
            id: "test-1".into(),
            name: "shirt.png".into(),
            mime: "image/png".into(),
            bytes: vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a],
        };
        let attachments = std::sync::Arc::new(vec![img]);
        let out = run_inspect(
            &db,
            &config,
            uid,
            attachments,
            json!({"question": "Is there a shirt?"}),
        )
        .await
        .unwrap();
        assert_eq!(out["status"], "ok");
        assert_eq!(out["inspected"], true);
        assert_eq!(out["received_image"], true);
        assert!(out["content"].as_str().unwrap().contains("blue shirt"));
    }

    #[tokio::test]
    async fn inspect_image_refuses_to_inspect_without_an_attached_image() {
        let db = crate::database::init("sqlite::memory:").await.unwrap();
        crate::database::run_migrations(&db).await.unwrap();
        let uid = sqlx::query_scalar::<_, i64>(
            "INSERT INTO users (email, password_hash) VALUES ('noid@sing.ai','x') RETURNING id",
        )
        .fetch_one(&db)
        .await
        .unwrap();
        let mut cfg = Config::load();
        cfg.logfare.api_key = Some("sk-test".into());
        let config = std::sync::Arc::new(cfg);
        let err = run_inspect(
            &db,
            &config,
            uid,
            std::sync::Arc::new(vec![]),
            json!({"question": "describe"}),
        )
        .await
        .unwrap_err();
        assert!(err.message.to_lowercase().contains("no image is attached"));
    }
}
