//! Task-management tools (Phase 4B).
//!
//! These describe a task plan the single agent maintains for the current work:
//! create/read/update/complete a plan's tasks, revise the plan, and cancel it.
//! All task data lives in the **browser's IndexedDB**; on the STATELESS/local-first
//! path these tools are intercepted by `LOCAL_DATA_TOOLS` in the chat stream and
//! executed client-side through the local-data tool bridge (they never run the
//! server-side `run` closure here). Registration here exists so the registry:
//!   1) offers each tool's argument schema to the model via `permitted_schemas`,
//!   2) tracks enable-state / permissions consistently, and
//!   3) has a safe fallback (`unavailable`) if a call ever reaches this closure
//!      (e.g. the bridge is disabled or the legacy path).
//!
//! None of these closures persist anything server-side; the model's tool results
//! come back from the browser with the REAL persisted task state.

use serde_json::{json, Value};

use super::params;
use crate::tools::errors::ToolError;
use crate::tools::registry::{ToolContext, ToolExecution, ToolRegistry};

/// A schema for a single task object the model can emit. `key` is a client-only
/// temporary id used to express `dependencies` between tasks before real ids are
/// assigned by the task engine. `dependencies` reference sibling `key`s.
pub(crate) fn task_object_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "title": { "type": "string", "description": "short, actionable title" },
            "description": { "type": "string", "description": "optional detail of what is to be done" },
            "completion_criteria": { "type": "string", "description": "concrete, checkable criteria for done" },
            "dependencies": {
                "type": "array",
                "items": { "type": "string", "description": "the `key` of a sibling task that must complete first" }
            },
            "key": { "type": "string", "description": "temporary client id used only to reference this task from other tasks' dependencies" }
        },
        "required": ["title"]
    })
}

/// Fallback `run` for a task-management tool. With the local-first bridge active
/// it is unreachable; if reached (bridge disabled / legacy path) report that the
/// tool is a browser-side capability and cannot run server-side.
pub(crate) fn local_only_run(
    _ctx: &ToolContext,
    _args: Value,
) -> futures::future::BoxFuture<'_, Result<Value, ToolError>> {
    Box::pin(async move {
        Err(ToolError::unavailable(
            "This is a browser-side task tool. It runs on the local-first path via the client tool bridge, not on the server.",
        ))
    })
}

/// Register the 6 task-management tools with schemas the model can call.
pub fn register(reg: &mut ToolRegistry) {
    let tasks_schema = json!({
        "type": "array",
        "description": "the ordered/any-order list of tasks for the plan",
        "items": task_object_schema(),
    });
    reg.register(ToolExecution {
        id: "create_task_plan",
        display_name: "Create task plan",
        description:
            "Create a practical plan for substantive multi-step work. In Ultra workflow mode, create or resume a tracked plan for every substantive request, including project/code work and concrete deliverables; simple factual or single-step requests can stay direct. Keep tasks small, actionable, and checkable; use dependencies only when order matters. If a plan already exists, resume it instead of creating another. If the user asked you to do the work, call begin_task_execution, mark each task in_progress before acting, and complete it with evidence. A plan alone is not completed work.",
        params: vec![
            params::string("title", "short plan title", true),
            params::string("objective", "what solving this achieves", true),
            params::string("rationale", "why this plan of action", false),
            params::json_object(
                "tasks",
                "list of tasks; each may name sibling `key`s its `dependencies` rely on",
                tasks_schema,
                true,
            ),
        ],
        timeout: std::time::Duration::from_secs(30),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "get_task_plan",
        display_name: "Get task plan",
        description:
            "Read this conversation's current plan, including its id, version, task ids, statuses, dependencies, and results. Call before changing a task or plan; use the returned identifiers and statuses instead of remembered or guessed values. If no plan exists, create one only when multi-step tracking is useful.",
        params: vec![],
        timeout: std::time::Duration::from_secs(30),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "update_task",
        display_name: "Update task",
        description:
            "Update one task using ids and status from the current conversation task-plan context or the latest get_task_plan result. Use in_progress when work starts, waiting_user only for a specific user decision, blocked for a concrete external blocker, and completed only with evidence in result. Dependencies must be complete before work starts. If the tool reports stale ids or a version conflict, reread the plan and rebuild the call; do not retry unchanged.",
        params: vec![
            params::string("plan_id", "the plan id returned by create/get", true),
            params::string("task_id", "the task id returned by create/get", true),
            params::string(
                "to",
                "target status: ready | in_progress | waiting_user | blocked | reviewing | completed",
                true,
            ),
            // optional; a stale version is rejected client-side to avoid clobbering edits.
            crate::tools::schemas::Param {
                default: None,
                ..params::integer("expected_version", "optional actual plan version from the latest result; omit if unknown, never guess zero", false, 0)
            },
            params::string("result", "short note/evidence (used when transitioning)", false),
        ],
        timeout: std::time::Duration::from_secs(30),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "complete_task",
        display_name: "Complete task",
        description:
            "Complete one task using ids from the latest plan. Include a concrete summary of work actually performed or verified; never mark planned or unverified work complete. Completing a task may make dependent tasks ready. If ids are stale, reread the plan before retrying.",
        params: vec![
            params::string("plan_id", "the plan id", true),
            params::string("task_id", "the task id", true),
            params::string("summary", "concrete summary/evidence of what was done", true),
        ],
        timeout: std::time::Duration::from_secs(30),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "revise_task_plan",
        display_name: "Revise task plan",
        description:
            "Adjust the plan after learning something new: add more tasks (optionally depending on existing or added sibling `key`s) and/or update the plan title. Pass the plan version you saw so stale edits are rejected.",
        params: vec![
            params::string("plan_id", "the plan id", true),
            crate::tools::schemas::Param {
                default: None,
                ..params::integer("expected_version", "the actual plan version from the latest result; stale edits are rejected", true, 0)
            },
            params::json_object(
                "add_tasks",
                "new tasks to append (with sibling `key` dependencies)",
                json!({
                    "type": "array",
                    "description": "new tasks to append",
                    "items": task_object_schema(),
                }),
                true,
            ),
            params::string("title", "optional revised plan title", false),
        ],
        timeout: std::time::Duration::from_secs(30),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "cancel_task_plan",
        display_name: "Cancel task plan",
        description:
            "Cancel the plan: ongoing/queued tasks become cancelled, completed tasks are preserved. Use when the user changes direction or the plan is no longer needed.",
        params: vec![params::string("plan_id", "the plan id", true)],
        timeout: std::time::Duration::from_secs(30),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "clear_task_plan",
        display_name: "Clear task plan",
        description:
            "DELETE the whole task list (all tasks and the plan) — unlike cancel_task_plan, which keeps the record. Use this when the user asks to remove/clear/delete the task list entirely, or to start fresh. This is irreversible; do not use it to merely stop remaining work (use cancel_task_plan for that).",
        params: vec![params::string(
            "plan_id",
            "the plan id to delete; omit to clear the conversation's current plan",
            false,
        )],
        timeout: std::time::Duration::from_secs(30),
        run: local_only_run,
    });

    reg.register(ToolExecution {
        id: "begin_task_execution",
        display_name: "Begin task execution",
        description:
            "Register a turn-scoped EXECUTION CONTRACT for tasks the user explicitly asked you to carry out, then start executing them. Pass the plan id (and optionally the specific task ids in scope; omit task_ids to advance all ready/queued work). Returns which tasks are ready to start, already completed, blocked, or waiting on dependencies, and the registered contract. MUST be invoked before claiming you are executing a plan — merely reading a plan is not execution. This tool does NOT run tasks itself; after calling it, drive the actual work with update_task/complete_task. ENTERING A CONTRACT IS A COMMITMENT: you MUST complete every in-scope task (drive update_task to in_progress, then complete_task with concrete evidence) before producing your final answer. Do NOT finish the turn mid-plan except when (a) every in-scope task reached a terminal state (completed, or blocked, or waiting_user with a concrete question), or (b) you deliver a genuinely substantive final summary of exactly what was and was not done and why. A bare \"I'll activate the tasks\" / \"computing statistics now\" line followed by an immediate stop is a BROKEN execution — instead of stopping, keep the loop going through the remaining tasks. If you truly cannot proceed, call revise/cancel or ask the user — never just stop silently.",
        params: vec![
            params::string("plan_id", "the plan id returned by create/get", true),
            params::strings("task_ids", "optional specific task ids to execute; omit to advance all ready/queued work", false),
        ],
        timeout: std::time::Duration::from_secs(30),
        run: local_only_run,
    });
}
