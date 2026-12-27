//! Lazy capability activation.
//!
//! The full tool registry is large: every serialized tool schema is attached to
//! every provider pass, so an ordinary question can carry ~13 KB (~3.8 K est.
//! tokens) of tool descriptors it never uses (the audit found task-planning and
//! subagent tools alone are ~44% of that). This module introduces a compact,
//! always-present activation mechanism:
//!
//!   * A small **default core** tool set is offered to the model up front.
//!   * One `activate_capabilities` tool describes the available **capability
//!     groups** (research, tasks, subagents, media, personal, utilities).
//!   * In `run_tool_loop`, when the model requests a group, the matching tool
//!     schemas are activated for the remainder of the turn — but **only** tools
//!     the user is actually permitted to use and that are enabled (activation
//!     simply pulls from the already DB-gated permitted set; it can never expose
//!     a disallowed tool).
//!   * Activation has its own small bounded budget, so requesting groups can
//!     never consume the user's normal tool-call budget or loop forever.
//!
//! The activation tool itself is not a registry tool: it is plumbing that always
//! works, independent of DB enablement/permissions. The tools it *activates* are
//! the real, permission-gated registry tools executed by `run_tool_call`.

use serde_json::Value;

use crate::providers::traits::ToolSpec;

/// The tool-id each capability group maps to.
pub const GROUP_TOOLS: &[(&str, &[&str])] = &[
    ("research", &["web_search"]),
    (
        "tasks",
        &[
            "create_task_plan",
            "get_task_plan",
            "update_task",
            "complete_task",
            "revise_task_plan",
            "cancel_task_plan",
            "clear_task_plan",
            "begin_task_execution",
        ],
    ),
    ("subagents", &["delegate_to_agent"]),
    (
        "media",
        &[
            "generate_image",
            "image_edit",
            "generate_image_variation",
            "inspect_image",
            "file_analysis",
            "python_sandbox",
            // In-browser Python (Pyodide/WASM). Local tool: runs client-side in
            // the web/desktop app via the local tool bridge. Exposed here so the
            // model can actually see and call it (it was registered but not in
            // any group, so it never appeared).
            "run_python",
        ],
    ),
    (
        "personal",
        &[
            "personal_memory",
            "conversation_search",
            "historical_message_retrieval",
        ],
    ),
    (
        "utilities",
        &[
            "skill",
            "calculator",
            "date_time",
            "unit_converter",
            "weather",
            "ask_user",
        ],
    ),
    (
        "artifacts",
        &[
            "create_artifact",
            "read_artifact",
            "edit_artifact",
            "list_artifact_sections",
            "view_artifact_section",
            "edit_artifact_section",
        ],
    ),
];

/// The tool id of the activation mechanism itself.
pub const ACTIVATE_TOOL: &str = "activate_capabilities";

/// A one-line human description of WHAT each group is for, so the model can route
/// an ask to the right group at activation time. Keyed by the same group names as
/// [`GROUP_TOOLS`]; drives the catalog text and the activation schema enum.
pub const GROUP_DESCRIPTIONS: &[(&str, &str)] = &[
    (
        "research",
        "live web search / fact-checking against external sources",
    ),
    (
        "tasks",
        "create, run and track a multi-step task plan (task planning & execution)",
    ),
    (
        "subagents",
        "assign independent tasks to general-purpose workers controlled by the main agent",
    ),
    (
        "media",
        "generate/edit/inspect images, analyze attached files, run Python (browser or sandbox) and render charts inline",
    ),
    (
        "personal",
        "access this user's saved personal memory and search their past conversations",
    ),
    (
        "utilities",
        "task guides, calculator, date/time, unit conversion, weather, and asking the user questions",
    ),
    (
        "artifacts",
        "create, view, list, and edit persistent artifacts/files in the workspace",
    ),
];

/// Human label describing each tool id (one short phrase) so the model understands
/// what activating a group actually unlocks. Falls back to the raw id.
fn tool_gloss(id: &str) -> &str {
    match id {
        "web_search" => "search the web",
        "create_task_plan" => "make a task plan",
        "get_task_plan" => "read the task plan",
        "update_task" => "update a task's status",
        "complete_task" => "complete a task with results",
        "revise_task_plan" => "revise the task plan",
        "cancel_task_plan" => "cancel the task plan",
        "begin_task_execution" => "begin executing a plan (declares the scope of work)",
        "delegate_to_agent" => "run a subtask in a subagent",
        "generate_image" => "generate an image",
        "image_edit" => "edit/transform an image",
        "generate_image_variation" => "vary an image",
        "inspect_image" => "inspect/analyze an image",
        "file_analysis" => "analyze an attached file",
        "python_sandbox" => "run Python",
        "run_python" => "run Python",
        "personal_memory" => "save/read personal memory",
        "conversation_search" => "search past conversations",
        "historical_message_retrieval" => "retrieve past messages",
        "skill" => "load a task guide",
        "calculator" => "calculate",
        "date_time" => "get date/time",
        "unit_converter" => "convert units",
        "weather" => "get weather",
        "ask_user" => "ask the user a question",
        "create_document" => "create a document/file",
        "read_document" => "read a document",
        "edit_document" => "edit a document",
        "create_artifact" => "create an artifact/file",
        "read_artifact" => "read an artifact",
        "edit_artifact" => "edit an artifact",
        "list_artifact_sections" => "list an artifact's sections",
        "view_artifact_section" => "view one section of an artifact",
        "edit_artifact_section" => "edit one section of an artifact",
        _ => id,
    }
}

/// The groups a model may request, with a clear description of what each unlocks,
/// so the model can route an ask to the right group at activation time.
pub fn group_catalog() -> String {
    let mut s = String::from(
        "Capabilities are grouped and gated. To use a gated tool, activate its group \
         (then call the tool in the same turn). Available groups:\n",
    );
    for (name, tools) in GROUP_TOOLS {
        let what = GROUP_DESCRIPTIONS
            .iter()
            .find(|(n, _)| *n == *name)
            .map(|(_, d)| *d)
            .unwrap_or("");
        let tools = tools
            .iter()
            .map(|id| format!("{id} ({})", tool_gloss(id)))
            .collect::<Vec<_>>()
            .join(", ");
        s.push_str(&format!("- {name}: {what}\n    unlocks: {tools}\n"));
    }
    s.push_str(
        "\nActivate a group ONLY when the conversation actually needs it; select the \
         one group (or few) whose tools match the task. Then run the unlocked tool.",
    );
    s
}

/// Every group name (for validation). Deduplicated from `GROUP_TOOLS`.
pub fn group_names() -> Vec<&'static str> {
    GROUP_TOOLS.iter().map(|(n, _)| *n).collect()
}

/// The default tool set offered on the first pass — the small, genuinely common
/// set. Modelled so `utilities` (wide) is *not* auto-loaded as "core"; the core
/// is a curated subset of always-useful tools, not a catch-all.
///
/// The task-planning tools and `ask_user` are CORE on purpose: they are the
/// interaction primitives the agent must reach for on its own (plan multi-step
/// work, ask a clarifying question) without the user having to prompt for them.
/// Gating them behind `activate_capabilities` meant the model rarely used them.
pub const CORE_TOOLS: &[&str] = &[
    "delegate_to_agent",
    "skill",
    "calculator",
    "date_time",
    "unit_converter",
    "weather",
    "ask_user",
    // Personal-data tools are always in the core set: the model must be able
    // to honor "remember this" / recall requests without a capability hop
    // (which it previously skipped, so memory was effectively never used).
    "personal_memory",
    "conversation_search",
    "historical_message_retrieval",
    "create_task_plan",
    "get_task_plan",
    "update_task",
    "complete_task",
    "revise_task_plan",
    "cancel_task_plan",
    "clear_task_plan",
    "begin_task_execution",
];

/// Build the `activate_capabilities` tool descriptor offered on every pass.
/// The `groups` param is constrained to the valid group names (an enum/allowlist)
/// so the model cannot invent or mistype a group and burn a turn.
pub fn activate_tool_spec() -> ToolSpec {
    let group_enum: Vec<String> = group_names().into_iter().map(String::from).collect();
    ToolSpec {
        name: ACTIVATE_TOOL.to_string(),
        description: format!(
            "Activate one or more capability groups for the rest of this turn. {}",
            group_catalog()
        ),
        parameters: serde_json::json!({
            "type": "object",
            "properties": {
                "groups": {
                    "type": "array",
                    "description": format!("The capability groups to activate (one or more of: {}).", group_enum.join(", ")),
                    "items": { "type": "string", "enum": group_enum },
                    "uniqueItems": true,
                    "minItems": 1
                }
            },
            "required": ["groups"],
            "additionalProperties": false,
        }),
    }
}

/// The maximum number of activation requests per turn. Independent of the normal
/// tool-call budget so capability discovery never starves real tool execution.
/// Generous: a long agentic turn may legitimately reach for several capability
/// groups (research, artifacts, tasks, media) as it works through a plan, so it
/// shouldn't be cut off at a tiny count; a pathological model that *only*
/// requests groups (never running a tool) is still bounded and terminates.
pub const MAX_ACTIVATIONS: usize = 12;

/// Validate a requested group set and extend `active` with the tool ids it maps
/// to — but ONLY tools present in `permitted` (the DB/permission-gated set). An
/// unknown group name or a group that resolves to no permitted tools is reported
/// but does not fail the whole request; at least one group must be valid.
///
/// Returns the list of tool ids newly activated (contact-free; ids only).
pub fn activate_groups<'a>(
    raw_args: &str,
    permitted: &std::collections::HashMap<&'a str, &Value>,
    active: &mut Vec<&'a str>,
) -> Result<Vec<String>, String> {
    let args: Value = serde_json::from_str(raw_args.trim()).unwrap_or(Value::Null);
    let requested: Vec<String> = args
        .get("groups")
        .and_then(|g| g.as_array())
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|v| v.as_str().map(String::from))
        .collect();
    if requested.is_empty() {
        return Err("activate_capabilities requires a non-empty \"groups\" list".to_string());
    }

    let all_names: Vec<&str> = group_names();
    let mut activated: Vec<String> = Vec::new();
    let mut unknown: Vec<String> = Vec::new();
    for group in &requested {
        let Some((_, ids)) = GROUP_TOOLS.iter().find(|(n, _)| *n == group.as_str()) else {
            unknown.push(group.clone());
            continue;
        };
        for id in *ids {
            // Only activate tools this user may actually see/use (permitted set).
            if permitted.contains_key(*id) && !active.contains(id) {
                active.push(id);
                activated.push(id.to_string());
            }
        }
    }
    if !unknown.is_empty() {
        let known = all_names.join(", ");
        if activated.is_empty() {
            return Err(format!(
                "unknown capability group(s): {}. Known groups: {known}.",
                unknown.join(", ")
            ));
        }
    }
    active.sort_unstable();
    Ok(activated)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn delegation_is_available_without_an_activation_hop() {
        assert!(CORE_TOOLS.contains(&"delegate_to_agent"));
        let registry = crate::tools::definitions::build_registry();
        let schema = registry.schema("delegate_to_agent").unwrap();
        assert_eq!(schema["required"], serde_json::json!(["task"]));
        assert!(schema["properties"].get("role").is_none());
        assert!(registry
            .validate(
                "delegate_to_agent",
                &serde_json::json!({"task": "Audit storage"})
            )
            .is_ok());
    }

    // A synthetic permitted set: only tools the mock "user" is allowed to use.
    // Values are 'static (test-only leak) so the ref-map lifetimes line up.
    fn static_value() -> &'static Value {
        &*Box::leak(Box::new(
            serde_json::json!({ "type": "object", "properties": {} }),
        ))
    }

    fn permitted_with(
        ids: &[&'static str],
    ) -> std::collections::HashMap<&'static str, &'static Value> {
        let empty = static_value();
        ids.iter().map(|id| (*id, empty)).collect()
    }

    fn insert(p: &mut std::collections::HashMap<&'static str, &'static Value>, id: &'static str) {
        p.insert(id, static_value());
    }

    #[test]
    fn activates_an_existing_group() {
        let mut permitted = permitted_with(&["web_search"]);
        insert(&mut permitted, "calculator");
        let mut active = vec!["calculator"];
        let activated =
            activate_groups(r#"{"groups":["research"]}"#, &permitted, &mut active).unwrap();
        assert_eq!(activated, vec!["web_search".to_string()]);
        assert!(active.contains(&"web_search"));
        // calculator stays (was already active); order is sorted.
        assert_eq!(active, vec!["calculator", "web_search"]);
    }

    #[test]
    fn activates_multiple_groups_in_one_request() {
        let permitted = permitted_with(&["web_search", "create_task_plan", "delegate_to_agent"]);
        let mut active = Vec::new();
        let activated = activate_groups(
            r#"{"groups":["research","tasks","subagents"]}"#,
            &permitted,
            &mut active,
        )
        .unwrap();
        assert_eq!(activated.len(), 3);
        assert!(active.contains(&"web_search"));
        assert!(active.contains(&"create_task_plan"));
        assert!(active.contains(&"delegate_to_agent"));
    }

    #[test]
    fn never_activates_a_disallowed_or_disabled_tool() {
        // `web_search` is NOT in `permitted` (disabled or unauthorized), so the
        // research group must activate nothing for it.
        let permitted = permitted_with(&["calculator"]); // no web_search
        let mut active = vec!["calculator"];
        let activated =
            activate_groups(r#"{"groups":["research"]}"#, &permitted, &mut active).unwrap();
        assert!(activated.is_empty(), "must not expose a non-permitted tool");
        assert!(!active.contains(&"web_search"));
    }

    #[test]
    fn unknown_group_is_reported() {
        let permitted = permitted_with(&["calculator"]);
        let mut active = vec!["calculator"];
        let err =
            activate_groups(r#"{"groups":["nonsense"]}"#, &permitted, &mut active).unwrap_err();
        assert!(err.contains("unknown capability group"));
        assert_eq!(active, vec!["calculator"]); // unchanged
    }

    #[test]
    fn empty_or_missing_groups_is_rejected() {
        let permitted = permitted_with(&["calculator"]);
        let mut active = vec!["calculator"];
        assert!(activate_groups(r#"{"groups":[]}"#, &permitted, &mut active).is_err());
        assert!(activate_groups(r#"{ }"#, &permitted, &mut active).is_err());
    }

    #[test]
    fn a_second_activation_is_idempotent() {
        let permitted = permitted_with(&["web_search"]);
        let mut active = Vec::new();
        activate_groups(r#"{"groups":["research"]}"#, &permitted, &mut active).unwrap();
        let again = activate_groups(r#"{"groups":["research"]}"#, &permitted, &mut active).unwrap();
        assert!(again.is_empty(), "already-activated tool is not re-added");
        assert_eq!(active.len(), 1);
    }

    #[test]
    fn activation_schema_enumerates_valid_group_names() {
        let spec = activate_tool_spec();
        let params = spec
            .parameters
            .as_object()
            .expect("params must be an object");
        let groups = &params["properties"]["groups"];
        assert_eq!(groups["uniqueItems"], serde_json::json!(true));
        assert_eq!(groups["minItems"], serde_json::json!(1));
        let enum_vals = groups["items"]["enum"]
            .as_array()
            .expect("the groups item must declare an enum");
        let names: Vec<&str> = enum_vals.iter().map(|v| v.as_str().unwrap()).collect();
        let all = group_names();
        for n in &all {
            assert!(
                names.contains(n),
                "group {n} must be in the activation enum"
            );
        }
        assert_eq!(
            names.len(),
            all.len(),
            "enum must not have duplicates/extras"
        );
        // The description should name the valid groups so the model can route.
        let desc = spec.description.to_lowercase();
        for n in &all {
            assert!(desc.contains(n), "description should mention group {n}");
        }
    }

    #[test]
    fn group_catalog_describes_what_each_group_does() {
        let cat = group_catalog();
        let lines: Vec<&str> = cat.lines().collect();
        // Each group must carry a human description (non-empty after the colon) and
        // an immediately-following "unlocks:" line listing its tool ids glossed with
        // "(what it does)".
        for (name, tools) in GROUP_TOOLS.iter().copied() {
            let group_line = lines
                .iter()
                .position(|l| l.starts_with(&format!("- {name}:")))
                .unwrap_or_else(|| panic!("missing catalog entry for {name}"));
            let desc = lines[group_line]
                .split_once(':')
                .map(|(_, d)| d.trim())
                .unwrap_or("");
            assert!(
                !desc.is_empty(),
                "group {name} must carry a human description in the catalog"
            );
            let unlocks_idx = group_line + 1;
            let unlocks = lines
                .get(unlocks_idx)
                .expect("unlocks line must directly follow the group header");
            assert!(
                unlocks.starts_with("    unlocks:"),
                "expected an unlocks line right after group {name}"
            );
            for tool in tools {
                assert!(
                    unlocks.contains(tool),
                    "unlocks line for {name} should list tool {tool}: {unlocks}"
                );
            }
            assert!(
                unlocks.contains('(') && unlocks.contains(')'),
                "unlocks line for {name} should gloss each tool with its purpose: {unlocks}"
            );
        }
        // The catalog should tell the model to RUN the unlocked tool, not just activate.
        assert!(
            cat.to_lowercase().contains("run the unlocked tool"),
            "catalog should instruct the model to use the unlocked tool: {cat}"
        );
    }
}
