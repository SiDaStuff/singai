//! First-party tool definitions.
//!
//! Each module defines one tool. `build_registry` collects them into a
//! [`ToolRegistry`]. Tools that need external infrastructure not yet available
//! (e.g. an isolated Python sandbox, media generation models) are registered but
//! report "unavailable" at execution time and default to disabled.

pub mod agent_tools;
pub mod artifact_management;
pub mod ask_user;
pub mod advanced_project_tools;
pub mod calculator;
pub mod command_review;
pub mod conversation_search;
pub mod date_time;
pub mod delegate_to_agent;
pub mod document_management;
pub mod end_turn;
pub mod mcp;
pub mod memory;
pub mod project_tools;
pub mod run_python_browser;
pub mod search_attachments;
pub mod task_management;
pub mod unit_converter;
pub mod view_attachment;
pub mod web_search;

// Stubs / integrations that require external infra or a configured media model.
pub mod file_analysis;
pub mod generate_image;
pub mod generate_image_variation;
pub mod image_common;
pub mod image_edit;
pub mod inspect_image;
pub mod python_sandbox;
pub mod transcribe_audio;
pub mod weather;

#[cfg(test)]
mod tools_all_test;

use std::time::Duration;

use serde_json::Value;

use super::errors::ToolError;
use super::registry::{ToolContext, ToolExecution, ToolRegistry};

/// Build and populate the tool registry with every first-party tool.
pub fn build_registry() -> ToolRegistry {
    let mut reg = ToolRegistry::new();
    web_search::register(&mut reg);
    calculator::register(&mut reg);
    date_time::register(&mut reg);
    unit_converter::register(&mut reg);
    weather::register(&mut reg);
    memory::register(&mut reg);
    conversation_search::register(&mut reg);
    task_management::register(&mut reg);
    document_management::register(&mut reg);
    artifact_management::register(&mut reg);
    mcp::register(&mut reg);
    project_tools::register(&mut reg);
    advanced_project_tools::register(&mut reg);
    agent_tools::register(&mut reg);
    delegate_to_agent::register(&mut reg);
    end_turn::register(&mut reg);
    command_review::register(&mut reg);
    run_python_browser::register(&mut reg);
    search_attachments::register(&mut reg);
    view_attachment::register(&mut reg);
    file_analysis::register(&mut reg);
    ask_user::register(&mut reg);
    generate_image::register(&mut reg);
    image_edit::register(&mut reg);
    generate_image_variation::register(&mut reg);
    inspect_image::register(&mut reg);
    transcribe_audio::register(&mut reg);
    python_sandbox::register(&mut reg);

    // ---- Tools gated on unavailable infrastructure (registered, disabled) ----
    // Kept visible to the admin dashboard so the capability is discoverable, but
    // never offered to a model: its closure always returns "not available".
    //
    // `document_creation` (a PDF/DOCX/XLSX stub) is deliberately NOT registered.
    // It always reported "not available yet" while the working text-document
    // tools (`create_document`/`read_document`/`edit_document`) sat beside it
    // under a near-identical name, so the model kept picking the broken one. The
    // real document path is `document_management`.
    reg.register(disabled_stub(
        "generate_video",
        "Generate video",
        "Generate a video with a configured video-generation model and authorized endpoint.",
        2,
        600,
    ));

    reg
}

/// A tool that always reports unavailable (registered so the registry/UI reflects it).
pub(crate) fn disabled_stub(
    id: &'static str,
    display_name: &'static str,
    description: &'static str,
    _max_calls: usize,
    timeout: u64,
) -> ToolExecution {
    ToolExecution {
        id,
        display_name,
        description,
        params: vec![super::schemas::Param {
            name: "request",
            ty: super::schemas::ParamType::String,
            description: "description of the requested operation",
            required: false,
            default: Some(Value::String(String::new())),
            custom_schema: None,
        }],
        timeout: Duration::from_secs(timeout),
        run: |_ctx: &ToolContext, _args: Value| {
            Box::pin(async move {
                Err::<Value, ToolError>(ToolError::unavailable("This tool is not available yet."))
            })
        },
    }
}

/// Build a BoxFuture tool impl helper used by tool modules.
#[allow(unused)]
pub(crate) fn ok(v: Value) -> futures::future::Ready<Result<Value, ToolError>> {
    futures::future::ready(Ok(v))
}

/// Parse a numeric string clause ("12.5", "3/4", "50%") used by calculator/converters.
pub(crate) fn parse_num(s: &str) -> Option<f64> {
    let s = s.trim();
    if let Some(stripped) = s.strip_suffix('%') {
        return stripped.trim().parse::<f64>().ok().map(|v| v / 100.0);
    }
    if let Some((a, b)) = s.split_once(['/', '÷']) {
        let ra = a.trim().parse::<f64>().ok()?;
        let rb = b.trim().parse::<f64>().ok()?;
        if rb == 0.0 {
            return None;
        }
        return Some(ra / rb);
    }
    s.parse::<f64>().ok()
}

/// Shared param helpers.
pub(crate) mod params {
    use super::super::schemas::Param;
    use super::super::schemas::ParamType;
    use serde_json::Value;

    pub fn string(name: &'static str, desc: &'static str, required: bool) -> Param {
        Param {
            name,
            ty: ParamType::String,
            description: desc,
            required,
            default: None,
            custom_schema: None,
        }
    }
    pub fn integer(name: &'static str, desc: &'static str, required: bool, default: i64) -> Param {
        Param {
            name,
            ty: ParamType::Integer,
            description: desc,
            required,
            default: Some(Value::from(default)),
            custom_schema: None,
        }
    }
    pub fn strings(name: &'static str, desc: &'static str, required: bool) -> Param {
        Param {
            name,
            ty: ParamType::Strings,
            description: desc,
            required,
            default: None,
            custom_schema: None,
        }
    }
    pub fn boolean(name: &'static str, desc: &'static str, default: bool) -> Param {
        Param {
            name,
            ty: ParamType::Boolean,
            description: desc,
            required: false,
            default: Some(Value::from(default)),
            custom_schema: None,
        }
    }
    /// A JSON-composite argument (object or array) with an explicit JSON Schema.
    pub fn json_object(
        name: &'static str,
        desc: &'static str,
        schema: serde_json::Value,
        required: bool,
    ) -> Param {
        Param {
            name,
            ty: ParamType::Json,
            description: desc,
            required,
            default: None,
            custom_schema: Some(schema),
        }
    }
}
