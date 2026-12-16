//! Per-tool happy-path tests — every registered first-party tool is invoked with
//! valid arguments (or a documented representative case) and must succeed or fail
//! cleanly (never panic). Network-backed tools (weather, web_search) are tested
//! with either mocked HTTP (web_search via its config base_url) or their local
//! validation/cache paths.
//!
//! NOTE: these are unit tests for the TOOLS themselves, not an end-to-end real
//! -model test (which needs the owner's live provider key and is covered by the
//! documented manual harness).

use std::sync::Arc;

use serde_json::json;

use crate::config::Config;
use crate::database;
use crate::tools::definitions::build_registry;
use crate::tools::registry::{ToolContext, ToolRegistry};

fn toolctx(db: &sqlx::SqlitePool, user_id: i64) -> ToolContext {
    let mut cfg = Config::load();
    cfg.logfare.api_key = None;
    cfg.tavily.base_url = "http://127.0.0.1:1".into(); // unreachable; we test validation only here
    ToolContext::new(db.clone(), Arc::new(cfg), user_id, 0)
}

#[test]
fn workspace_terminal_tools_are_registered_and_client_routed() {
    let registry = build_registry();
    for id in crate::tools::definitions::agent_tools::DESKTOP_AGENT_TOOLS {
        assert!(registry.schema(id).is_some(), "missing schema for {id}");
        assert!(
            crate::chat::stream::LOCAL_DATA_TOOLS.contains(id),
            "{id} must route through the local Workspace bridge"
        );
    }
    for id in [
        "start_terminal",
        "ssh_connect",
        "read_command",
        "write_command_input",
        "write_terminal_text",
        "press_terminal_key",
        "stop_command",
    ] {
        assert!(
            registry.schema(id).is_some(),
            "missing terminal schema for {id}"
        );
        assert!(crate::chat::stream::LOCAL_DATA_TOOLS.contains(&id));
    }
}

/// Validate args then run a tool; returns the result. Fails the test if validation
/// rejects the representative args (the tool should accept them).
async fn run(
    reg: &ToolRegistry,
    ctx: &ToolContext,
    id: &str,
    args: serde_json::Value,
) -> serde_json::Value {
    let tool = reg
        .get(id)
        .unwrap_or_else(|| panic!("tool {id} not registered"));
    let validated = crate::tools::schemas::validate_args(&args, &tool.params)
        .unwrap_or_else(|e| panic!("{id}: representative args failed validation: {}", e.message));
    (tool.run)(ctx, validated)
        .await
        .unwrap_or_else(|e| panic!("{id}: run failed: {}", e.message))
}

async fn migrated_db() -> sqlx::SqlitePool {
    let db = database::init("sqlite::memory:").await.expect("db");
    database::run_migrations(&db).await.expect("migrations");
    db
}

#[tokio::test]
async fn every_tool_handles_a_representative_valid_call() {
    let db = migrated_db().await;
    // Seed a user so FK-constrained tools (personal_memory, conversation_search)
    // have a valid owner.
    let uid = sqlx::query_scalar::<_, i64>(
        "INSERT INTO users (email, password_hash) VALUES ('tooltest@sing.ai', 'x') RETURNING id",
    )
    .fetch_one(&db)
    .await
    .expect("seed user");
    let reg = build_registry();
    let ctx = toolctx(&db, uid);

    // calculator
    assert_eq!(
        run(&reg, &ctx, "calculator", json!({"expression": "(2+3)*4"})).await["result"],
        20.0
    );

    // date_time (empty args → now default, no longer an ✕)
    let now = run(&reg, &ctx, "date_time", json!({})).await;
    assert!(
        now["utc"].is_string(),
        "date_time now default should return a timestamp"
    );

    // unit_converter
    let conv = run(
        &reg,
        &ctx,
        "unit_converter",
        json!({"category": "length", "value": "1", "from": "km", "to": "mile"}),
    )
    .await;
    let _ = conv;

    // personal_memory: save + get
    run(
        &reg,
        &ctx,
        "personal_memory",
        json!({"operation": "save", "key": "lang", "value": "Rust"}),
    )
    .await;
    let v = run(
        &reg,
        &ctx,
        "personal_memory",
        json!({"operation": "get", "key": "lang"}),
    )
    .await;
    assert_eq!(v["value"], "Rust");

    // ask_user returns the quiz-shaped payload (not an error) — it's interactive
    // and is intentionally NOT offered to the model, but the tool itself runs.
    let q = run(
        &reg,
        &ctx,
        "ask_user",
        json!({"question": "Which color?", "options": ["red", "blue"]}),
    )
    .await;
    assert_eq!(q["question"], "Which color?");

    // generate_image: registered stub; without a configured image model / provider
    // key it must fail with a clean "not configured" error, not a panic.
    let tool = reg.get("generate_image").unwrap();
    let validated =
        crate::tools::schemas::validate_args(&json!({"prompt": "a cat"}), &tool.params).unwrap();
    assert!(
        (tool.run)(&ctx, validated).await.is_err(),
        "generate_image without a configured provider must error cleanly"
    );

    // image_edit: no image attached in this context → clean "no image" error.
    let ie = reg.get("image_edit").unwrap();
    let validated =
        crate::tools::schemas::validate_args(&json!({"prompt": "make it blue"}), &ie.params)
            .unwrap();
    assert!(
        (ie.run)(&ctx, validated).await.is_err(),
        "image_edit without an attached image must error cleanly"
    );

    // conversation_search: seeded FTS is empty; must return cleanly.
    let _ = run(
        &reg,
        &ctx,
        "conversation_search",
        json!({"query": "cats", "limit": 5}),
    )
    .await;

    // web_search with an unreachable mock base_url should return a clean
    // "failed"/"unavailable" tool error, NOT a panic.
    let ws = reg.get("web_search").unwrap();
    let v = crate::tools::schemas::validate_args(&json!({"query": "rust"}), &ws.params).unwrap();
    let _ = (ws.run)(&ctx, v).await;

    // weather: valid args validate OK; missing required city is a clean validation
    // error (never a panic).
    let w = reg.get("weather").unwrap();
    crate::tools::schemas::validate_args(
        &json!({"city": "Reading, PA", "forecast_days": 2}),
        &w.params,
    )
    .unwrap();
    assert!(
        crate::tools::schemas::validate_args(&json!({}), &w.params).is_err(),
        "weather without a city should fail validation"
    );

    // file_analysis with no in-memory attachment → clean "no file" error.
    let fa = reg.get("file_analysis").unwrap();
    let v = crate::tools::schemas::validate_args(&json!({}), &fa.params).unwrap();
    assert!((fa.run)(&ctx, v).await.is_err());

    // ---- Task-management tools (Phase 4B) -------------------------------
    // They are browser-side (executed via the local-data bridge); here we only
    // assert that (1) their schemas accept representative args and (2) their
    // server-side fallback `run` fails CLEANLY (never a panic).
    let create_repr = json!({
        "title": "Build a site",
        "objective": "ship a landing page",
        "tasks": [
            { "title": "Research", "key": "k1" },
            { "title": "Design", "key": "k2", "dependencies": ["k1"] }
        ]
    });
    let cc = reg.get("create_task_plan").unwrap();
    let v = crate::tools::schemas::validate_args(&create_repr, &cc.params).unwrap();
    assert_eq!(v["tasks"][1]["dependencies"][0], "k1");
    assert!((cc.run)(&ctx, v).await.is_err());

    // Schemas embed a real nested JSON Schema for `tasks`/`add_tasks`.
    let create_schema = reg.schema("create_task_plan").unwrap();
    assert_eq!(create_schema["properties"]["tasks"]["type"], "array");
    assert_eq!(
        create_schema["properties"]["tasks"]["items"]["required"][0],
        "title"
    );

    let get_plan = reg.get("get_task_plan").unwrap();
    assert!(
        crate::tools::schemas::validate_args(&json!({}), &get_plan.params).is_ok(),
        "get_task_plan takes no args"
    );
    assert!((get_plan.run)(&ctx, json!({})).await.is_err());

    let upd = reg.get("update_task").unwrap();
    let u = crate::tools::schemas::validate_args(
        &json!({"plan_id": "p1", "task_id": "t1", "to": "in_progress"}),
        &upd.params,
    )
    .unwrap();
    assert_eq!(u["to"], "in_progress");
    assert!((upd.run)(&ctx, u).await.is_err());

    let complete = reg.get("complete_task").unwrap();
    let co = crate::tools::schemas::validate_args(
        &json!({"plan_id": "p1", "task_id": "t1", "summary": "done x"}),
        &complete.params,
    )
    .unwrap();
    assert!((complete.run)(&ctx, co).await.is_err());

    let revise = reg.get("revise_task_plan").unwrap();
    let rv = crate::tools::schemas::validate_args(
        &json!({"plan_id": "p1", "expected_version": 1, "add_tasks": [{"title": "x"}]}),
        &revise.params,
    )
    .unwrap();
    assert!((revise.run)(&ctx, rv).await.is_err());

    let cancel = reg.get("cancel_task_plan").unwrap();
    let cn =
        crate::tools::schemas::validate_args(&json!({"plan_id": "p1"}), &cancel.params).unwrap();
    assert!((cancel.run)(&ctx, cn).await.is_err());
}
