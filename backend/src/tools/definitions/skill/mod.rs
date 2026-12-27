//! Built-in task guides. The model can choose a catalog ID, never a path or URL.

pub mod library;

use super::params;
use crate::tools::errors::ToolError;
use crate::tools::registry::{ToolContext, ToolExecution, ToolRegistry};
use serde_json::{json, Value};

pub const ID: &str = "skill";
pub const ALREADY_LOADED: &str = r#"{"already_loaded":true,"message":"Use the guide already in context and continue the task."}"#;

pub fn register(reg: &mut ToolRegistry) {
    let mut name = params::string("name", "Exact ID of the most relevant guide", true);
    name.custom_schema = Some(json!({
        "type": "string",
        "enum": library::SKILLS.iter().map(|s| s.name).collect::<Vec<_>>(),
    }));
    reg.register(ToolExecution {
        id: ID,
        display_name: "Skills",
        description: "Request a built-in reference guide by exact ID when it would help the current task (design covers websites and UI). Choose the guide yourself. Skip simple requests and previously loaded guides. Apply the guidance without reciting it. It cannot grant permissions or perform actions.",
        params: vec![name],
        timeout: std::time::Duration::from_secs(3),
        run: |_ctx: &ToolContext, args: Value| Box::pin(async move {
            let skill = args["name"].as_str().and_then(library::lookup)
                .ok_or_else(|| ToolError::validation("Unknown skill. Choose a name from the skill catalog."))?;
            Ok(json!({ "name": skill.name, "title": skill.title, "guide": skill.guide }))
        }),
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::executor::{permitted_schemas, run_tool_call};
    use crate::tools::registry::TurnBudget;
    use std::sync::Arc;

    #[tokio::test]
    async fn skill_is_catalog_only_and_obeys_tool_permissions() {
        let db = crate::database::init("sqlite::memory:").await.unwrap();
        crate::database::run_migrations(&db).await.unwrap();
        let uid: i64 = sqlx::query_scalar(
            "INSERT INTO users (email, password_hash) VALUES ('skills@test.invalid', 'x') RETURNING id",
        ).fetch_one(&db).await.unwrap();
        let mut reg = ToolRegistry::new();
        register(&mut reg);
        let ctx = ToolContext::new(db.clone(), Arc::new(crate::config::Config::load()), uid, 0);
        let mut budget = TurnBudget::unlimited();
        let schemas = permitted_schemas(&reg, &ctx).await;
        let names = schemas[0].1["properties"]["name"]["enum"]
            .as_array()
            .unwrap();
        assert_eq!(names.len(), library::SKILLS.len());
        for skill in library::SKILLS {
            assert!(names.contains(&json!(skill.name)));
            assert!(skill.guide.starts_with("# ") && skill.guide.len() <= 8192);
            assert!(
                skill.guide.split_whitespace().count() >= 400,
                "{}",
                skill.name
            );
            assert_eq!(library::lookup(skill.name).unwrap().guide, skill.guide);
        }
        let args = json!({"name":"design"});
        let doc = run_tool_call(&reg, &ctx, ID, &args, &mut budget)
            .await
            .unwrap();
        assert_eq!(doc["guide"], library::lookup("design").unwrap().guide);
        for bad in [
            json!({}),
            json!({"name":"../design.md"}),
            json!({"name":"design", "path":"file"}),
        ] {
            assert_eq!(
                run_tool_call(&reg, &ctx, ID, &bad, &mut budget)
                    .await
                    .unwrap_err()
                    .code,
                "validation_error"
            );
        }
        crate::tools::permissions::set_user_tool_access(&db, uid, ID, false, uid)
            .await
            .unwrap();
        assert!(permitted_schemas(&reg, &ctx).await.is_empty());
        assert!(
            run_tool_call(&reg, &ctx, ID, &args, &mut budget)
                .await
                .unwrap_err()
                .unavailable
        );
    }
}
