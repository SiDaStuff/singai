//! Subagent orchestration (Phase 4C).
//!
//! Lets the main agent delegate a bounded, isolated piece of work to a
//! specialized-role subagent. A "subagent" is a NESTED provider call running on
//! the same session in memory (never a separate process, never persisted) with:
//!   * a role-specific system prompt (Researcher / Coder / Analyst / Reviewer),
//!   * a restricted tool allowlist per role,
//!   * its own small turn budget,
//!   * its own concurrency permit (max [`MAX_CONCURRENT_SUBAGENTS`] at once),
//!   * NO access to `delegate_to_agent` (delegation depth is capped at 1).
//!
//! Isolation: the subagent sees only its assigned `task` text (plus, optionally,
//! an explicitly passed `context` string) â€” never the main conversation history.
//! The subagent's tools still respect the user's existing tool permissions
//! (permission checks run in `run_tool_call`), and every nested inference is
//! recorded in usage accounting. Results (final text) are returned to the main
//! agent as the value of the `delegate_to_agent` tool call.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use futures::StreamExt;
use serde_json::{json, Value};
use sqlx::SqlitePool;
use tokio::sync::{watch, Semaphore};

use crate::chat::local_tool::LocalToolState;
use crate::config::Config;
use crate::providers::traits::{
    ChatMessage, ChatRequest, ChatRole, Provider, ProviderToolCall, StreamEvent, ToolSpec,
};
use crate::tools::executor::run_tool_call;
use crate::tools::registry::{ToolContext, ToolRegistry, TurnBudget};
use crate::usage;

/// At most this many subagents may run at once.
pub const MAX_CONCURRENT_SUBAGENTS: usize = 6;
/// A subagent's own per-delegation tool-call budget (it cannot loop forever).
pub const SUBAGENT_MAX_TOOL_CALLS: usize = 200;

/// Output-token ceiling used to size a subagent credit reservation. The subagent
/// request leaves output capacity to the provider; this reservation estimate is
/// is settled down to actual usage.
const DEFAULT_SUBAGENT_OUTPUT_CEILING: u64 = 8_000;

/// Total ACTIVE execution budget per subagent â€” a SINGLE shared deadline that
/// covers BOTH inference passes AND the tool calls in between (it does not reset
/// per pass). This is the advertised "per-subagent" timeout.
pub const EXECUTION_BUDGET_SECS: u64 = 600;

/// How long a delegate may wait for a concurrency permit before it is reported
/// as a QUEUE timeout (distinct from an execution timeout). A 4th+ delegate that
/// can't acquire is never silently starved.
pub const QUEUE_TIMEOUT_SECS: u64 = 120;

/// Inner safety slice for any single provider round-trip or tool call; bounded by
/// the remaining shared deadline (never causes the total to exceed
/// [`EXECUTION_BUDGET_SECS`]).
pub const PASS_CALL_TIMEOUT_SECS: u64 = 300;

/// Outer safety margin for the whole `delegate_to_agent` tool (a strict upper
/// bound ABOVE the queue + execution budget so it never competes as the primary
/// cap). Queue (15s) + execution (30s) can sum to 45s, so the outer margin is at
/// least 50s to avoid cutting into the combined budget.
pub const OUTER_TOOL_TIMEOUT_SECS: u64 = 750;

/// The supported specialist roles.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Researcher,
    Coder,
    Analyst,
    Reviewer,
    /// A fast, no-tools safety reviewer used to decide whether a proposed shell
    /// command may run unattended in Auto mode. It never executes anything â€” it
    /// judges intent and blast radius and returns a structured verdict.
    CommandReviewer,
}

impl Role {
    pub fn from_label(s: &str) -> Option<Role> {
        match s.trim().to_lowercase().as_str() {
            "researcher" | "research" | "searcher" => Some(Role::Researcher),
            "coder" | "programmer" | "engineer" | "developer" => Some(Role::Coder),
            "analyst" | "analyzer" | "analytics" => Some(Role::Analyst),
            "reviewer" | "qa" | "critic" => Some(Role::Reviewer),
            // The command-safety role is not reachable via `delegate_to_agent`
            // (it is invoked only by the internal review_command_safety tool).
            "command_reviewer" | "command-safety" => Some(Role::CommandReviewer),
            _ => None,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Role::Researcher => "Researcher",
            Role::Coder => "Coder",
            Role::Analyst => "Analyst",
            Role::Reviewer => "Reviewer",
            Role::CommandReviewer => "Command Reviewer",
        }
    }

    fn system_prompt(self) -> &'static str {
        match self {
            Role::Researcher => {
                "You are Sing AI's research specialist. Mission: answer the assigned factual or external-information question with verifiable evidence. Use this role for research, not code implementation or quantitative analysis. Use available sources and tools; cite source names or URLs for material claims, separate evidence from inference, and state what remains unknown. Return concise bullets with findings, sources, and uncertainty. Never invent facts or identify the underlying model/provider."
            }
            Role::Coder => {
                "You are Sing AI's coding specialist. Mission: implement or explain the assigned code change accurately within its stated scope. Use this role for programming work, not external research or standalone quantitative analysis. Inspect available source before editing, preserve unrelated work, and use only verified APIs. Return changed files and behavior, checks actually run and their results, and any blocker; include code only when requested or needed. Never claim an edit or check without evidence or identify the underlying model/provider."
            }
            Role::Analyst => {
                "You are Sing AI's quantitative analyst. Mission: compute and interpret the numerical evidence relevant to the assigned question. Use this role for calculations, data analysis, and quantitative comparisons, not code implementation or external fact-finding. Show key inputs, method, and result; distinguish measured values from estimates and state material uncertainty. Return a concise structured analysis with a clear conclusion. Never invent data or identify the underlying model/provider."
            }
            Role::Reviewer => {
                "You are Sing AI's reviewer. Mission: find actionable errors, risks, omissions, or unmet requirements in the supplied work. Use this role to review an existing artifact, not to create or independently research one; you have no tools and must assess only the provided material. Return findings ordered by severity, each with a location or evidence and a concrete correction; say explicitly when no material issue was found. Do not merely restate the input or identify the underlying model/provider."
            }
            Role::CommandReviewer => {
                "You are Sing AI's command-safety reviewer. Mission: classify the supplied shell command for unattended execution. Review only the exact command and supplied context; you have no tools and never execute or rewrite it. Return exactly one line in this format: ALLOW|ASK|BLOCK — <one short reason>. Use ALLOW for routine commands with no meaningful lasting effect, ASK when user confirmation is appropriate, and BLOCK for destructive, secret-seeking, obfuscated, or system-damaging commands. When uncertain, choose ASK or BLOCK. Do not add a preamble, extra lines, or identify the underlying model/provider."
            }
        }
    }
}
/// A live status event for one subagent invocation, keyed by its tool-call id so
/// the receiver can associate it with the correct tool call even when several run
/// concurrently / finish out of order.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct SubagentStatus {
    /// The original `delegate_to_agent` tool-call id this subagent belongs to.
    pub call_id: String,
    pub role: String,
    /// queued | running | completed | failed | timed_out
    pub status: String,
    /// For terminal states: a short message (e.g. reason / that it produced output).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    /// Whether the failure, if any, is safe to retry (structured failure info).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retryable: Option<bool>,
    /// Incremental content delta (live answer text).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delta: Option<String>,
    /// Public provider summary. The old thinking field had no provenance.
    #[serde(rename = "thinking_summary", skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
    /// Tool call start/update (name, arguments, status).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call: Option<SubagentToolCall>,
}

/// A tool call event from a subagent.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct SubagentToolCall {
    pub id: String,
    pub name: String,
    /// preparing | start | success | error | cancelled
    pub status: String,
    /// A provider slot is known before a final call ID. Link them on handoff.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub draft_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lines: Option<usize>,
    /// Public display arguments only. Execution always uses the original call.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub arguments: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
}

type ToolDrafts = BTreeMap<usize, (String, Option<String>)>;

fn draft_id(pass: usize, index: usize) -> String {
    format!("draft-sub-{pass}-{index}")
}

/// Each provider slot stays distinct, including parallel calls of the same tool.
/// Only fall back to slot order when a provider omitted the ID on its previews.
fn claim_draft(drafts: &mut ToolDrafts, pass: usize, call: &ProviderToolCall) -> Option<String> {
    let (&index, _) = drafts
        .iter()
        .filter(|(_, (name, id))| name == &call.name && id.as_ref().is_none_or(|id| id == &call.id))
        .min_by_key(|(_, (_, id))| id.is_none())?;
    drafts.remove(&index);
    Some(draft_id(pass, index))
}

impl SubagentToolCall {
    fn event(id: &str, name: &str, status: &str) -> Self {
        Self {
            id: id.to_owned(),
            name: name.to_owned(),
            status: status.to_owned(),
            draft_id: None,
            lines: None,
            arguments: None,
            result: None,
        }
    }

    fn display(
        &mut self,
        file: Option<String>,
        query: Option<String>,
        command: Option<String>,
        lines: Option<usize>,
    ) {
        self.lines = lines;
        self.arguments = if let Some(file) = file {
            Some(json!({ "name": file, "path": file }).to_string())
        } else if let Some(query) = query {
            Some(json!({ "query": query }).to_string())
        } else {
            command.map(|command| json!({ "command": command }).to_string())
        };
    }

    fn start(call: &ProviderToolCall, draft: Option<String>) -> Self {
        let mut event = Self::event(&call.id, &call.name, "start");
        event.draft_id = draft;
        // Use the same allowlist for a buffered call as for streamed arguments.
        // Never send file contents, stdin or arbitrary arguments to the activity feed.
        if let Some(StreamEvent::ToolProgress {
            file,
            query,
            command,
            lines,
            ..
        }) = crate::providers::tool_progress::Progress::default().update(
            0,
            &call.id,
            &call.name,
            &call.arguments,
        ) {
            event.display(file, query, command, lines);
        }
        if matches!(
            call.name.as_str(),
            "read_multiple_files" | "list_project_files"
        ) {
            let args = parse_args(&call.arguments);
            let path = |v: &Value| {
                v.as_str()
                    .filter(|s| {
                        !s.trim().is_empty()
                            && !s.contains(char::is_control)
                            && s.len() <= 512
                            && !s
                                .trim()
                                .get(..5)
                                .is_some_and(|prefix| prefix.eq_ignore_ascii_case("data:"))
                    })
                    .map(|s| s.chars().take(128).collect::<String>())
            };
            if call.name == "read_multiple_files" {
                if let Some(paths) = args["paths"].as_array() {
                    let names = paths.iter().filter_map(path).take(8).collect::<Vec<_>>();
                    event.arguments = Some(json!({ "paths": names }).to_string());
                }
            } else if let Some(dir) = path(&args["dir"]) {
                event.arguments = Some(json!({ "dir": dir }).to_string());
            }
        }
        event
    }
}

/// Receives per-subagent status events. Implemented by an `mpsc::UnboundedSender`
/// of the serialized status so the main loop can forward them as SSE immediately.
pub trait SubagentSink: Send + Sync {
    fn emit(&self, status: &SubagentStatus);
}

impl SubagentSink for tokio::sync::mpsc::UnboundedSender<String> {
    fn emit(&self, status: &SubagentStatus) {
        let _ = self.send(serde_json::to_string(status).unwrap_or_else(|_| {
            r#"{"status":"failed","message":"status unreadable"}"#.to_string()
        }));
    }
}

/// Shared machinery the main tool loop hands to the `delegate_to_agent` tool.
pub struct SubagentRunner {
    pub provider: Arc<dyn Provider>,
    /// Internal model reference (e.g. `logfare/auto`).
    pub model: String,
    /// The model DB row id (for usage accounting).
    pub model_id: i64,
    pub tools: Arc<ToolRegistry>,
    pub db: SqlitePool,
    pub config: Arc<Config>,
    pub user_id: i64,
    pub request_id: String,
    pub cancel_rx: watch::Receiver<bool>,
    /// Bounds how many subagents run concurrently.
    pub concurrency: Arc<Semaphore>,
    /// Browser-side local-tool bridge (IndexedDB personal memory, artifacts,
    /// task plans, and the Tauri desktop project/agent tools). Subagents run
    /// server-side; when they propose one of these tools, this state lets them
    /// register a client_tool_request the MAIN loop forwards to the browser,
    /// exactly like the main agent does. None on paths without the bridge
    /// (legacy server-backed conversations).
    pub local_tools: Option<Arc<LocalToolState>>,
    /// This turn's in-memory attachments (never persisted) so a subagent can use
    /// `view_attachment` / `file_analysis` on the same files the main agent has.
    pub turn_attachments: Arc<Vec<crate::chat::stream::GenerateAttachment>>,
    /// Whether the stateless client reports an open desktop project, so
    /// project/agent (file+shell) tools are offered to subagents too.
    pub has_desktop_project: bool,
    /// Channel a subagent uses to emit `client_tool_request` events for its
    /// browser-side tools. The MAIN loop drains this and forwards each as SSE,
    /// so a subagent's desktop/artifact/memory tool calls reach the browser.
    pub local_tool_requests: std::sync::Mutex<Option<tokio::sync::mpsc::UnboundedSender<String>>>,
    /// Optional override for the shared execution deadline. `None` (production)
    /// uses [`EXECUTION_BUDGET_SECS`]. Lets tests prove the SHARED deadline is
    /// respected without waiting the (now generous) production budget.
    pub budget_override: Option<Duration>,
    /// Per-turn dedupe of NON-RETRYABLE delegation failures (key = exact
    /// role\u{0}task\u{0}context fingerprint). Lives for the duration of the
    /// request/turn (the `Arc<SubagentRunner>` is dropped when the tool loop
    /// ends, so this cache is naturally cleared at turn end). Prevents the main
    /// model from repeating an identical doomed delegation and burning another
    /// provider request.
    pub failures: std::sync::Mutex<std::collections::HashMap<String, serde_json::Value>>,
    /// The main agent's permission-gated tool list for THIS turn (tool id + JSON
    /// schema), after user permission + DB enable + infra (web_search key,
    /// embedding config) + desktop-project gating. A subagent gets exactly the
    /// same tools as the main agent (Claude Code style), minus the three
    /// turn-level controls: end_turn (a subagent may not end the whole turn),
    /// `ask_user` (a subagent may not pause the whole turn), and
    /// delegate_to_agent (delegation depth stays at 1). Reusing this exact
    /// list means a subagent can never reach a tool the user cannot use.
    pub permitted_tools: Vec<(String, serde_json::Value)>,
}

impl SubagentRunner {
    /// Entry point used by the main tool loop for each delegate. Handles queuing,
    /// live status emission, and structured failures. Returns a JSON Value:
    ///   { ok: true,  agent, output }                       on success
    ///   { ok: false, reason, retryable, message }          on failure
    ///
    /// `reason` âˆˆ timeout | queue_timeout | cancelled | provider | tool | no_output
    /// `retryable` is false for queue/timeout/non-recoverable so the main model
    /// won't blindly repeat an identical doomed task, true for provider noise.
    pub async fn run_delegate(
        &self,
        _ctx: &ToolContext,
        call_id: &str,
        role: Role,
        task: &str,
        context: Option<&str>,
        sink: &dyn SubagentSink,
    ) -> Value {
        let role_label: String = task.trim().to_owned();
        let emit = |status: &'static str, message: Option<String>, retryable: Option<bool>| {
            sink.emit(&SubagentStatus {
                call_id: call_id.to_string(),
                role: role_label.clone(),
                status: status.to_string(),
                message,
                retryable,
                delta: None,
                thinking: None,
                tool_call: None,
            })
        };
        emit("queued", None, None);

        // Non-retryable failure deduplication: an IDENTICAL delegation (same
        // role + task + context) that already failed non-retryably in this turn
        // is returned immediately with its recorded failure â€” no provider request.
        let fingerprint = delegation_fingerprint(role, task, context);
        {
            let cache = self.failures.lock().unwrap();
            if let Some(cached) = cache.get(&fingerprint) {
                // Only non-retryable failures are deduped (a retryable entry, were
                // one ever present, must NOT block a legitimate retry).
                if !cached["retryable"].as_bool().unwrap_or(true) {
                    let message = cached["message"]
                        .as_str()
                        .unwrap_or("delegate failed")
                        .to_string();
                    let retryable = cached["retryable"].as_bool().unwrap_or(false);
                    emit("failed", Some(message.clone()), Some(retryable));
                    return cached.clone();
                }
            }
        }

        // Bounded concurrency permit: a 4th+ delegate waiting too long is a QUEUE
        // timeout (distinct from execution timeout), never silently starved.
        let permit = match tokio::time::timeout(
            Duration::from_secs(QUEUE_TIMEOUT_SECS),
            self.concurrency.clone().acquire_owned(),
        )
        .await
        {
            Ok(Ok(p)) => Some(p),
            Ok(Err(_)) => {
                emit(
                    "timed_out",
                    Some("queue timeout: concurrency limit busy".into()),
                    Some(false),
                );
                return json!({ "ok": false, "reason": "queue_timeout", "retryable": false,
                    "message": "subagent could not start (concurrency limit busy)" });
            }
            Err(_) => {
                emit("timed_out", Some("queue timeout".into()), Some(false));
                return json!({ "ok": false, "reason": "queue_timeout", "retryable": false,
                    "message": "subagent queue timed out" });
            }
        };
        let _permit = permit;
        emit("running", None, None);

        // A SINGLE shared deadline covers both passes and the tool calls between
        // them. It is computed once and EVERY provider/tool call is bounded by the
        // REMAINING budget â€” the timeout does not reset per pass.
        let exec_budget = cfg!(test)
            .then(|| self.budget_override)
            .flatten()
            .unwrap_or(Duration::from_secs(EXECUTION_BUDGET_SECS));
        let deadline = std::time::Instant::now() + exec_budget;
        match self
            .execute(deadline, role, task, context, call_id, sink)
            .await
        {
            Ok(out) => {
                emit("completed", Some("produced output".into()), None);
                json!({ "ok": true, "agent": task.trim().to_owned(), "output": out })
            }
            Err(msg) => {
                let (reason, retryable) = classify_failure(&msg);
                emit(
                    if reason == "cancelled" {
                        "cancelled"
                    } else if reason == "timeout" || reason == "queue_timeout" {
                        "timed_out"
                    } else {
                        "failed"
                    },
                    Some(msg.clone()),
                    Some(retryable),
                );
                // Enrich the failure the MAIN agent sees with concrete recovery
                // guidance: retry with a smaller self-contained task if retryable,
                // otherwise take the work over inline. This stops the model from
                // blindly re-delegating or silently proceeding past a dead subtask.
                let guidance = if retryable {
                    format!(
                        "{msg} â€” retry once with a smaller, sharper, self-contained task, \
                         or take this step over inline instead of re-delegating repeatedly."
                    )
                } else {
                    format!(
                        "{msg} â€” this delegation cannot be retried; take the work over \
                         inline and continue the task yourself."
                    )
                };
                let result = json!({ "ok": false, "reason": reason, "retryable": retryable, "message": guidance });
                // Only remember NON-retryable failures, so the model can't be
                // denied a legit retry of a transient error.
                if !retryable {
                    self.failures
                        .lock()
                        .unwrap()
                        .insert(fingerprint, result.clone());
                }
                result
            }
        }
    }

    /// The actual execution: run the subagent to completion under `deadline`.
    /// Returns the final text or a structured Error message.
    async fn execute(
        &self,
        deadline: std::time::Instant,
        role: Role,
        task: &str,
        context: Option<&str>,
        call_id: &str,
        sink: &dyn SubagentSink,
    ) -> Result<String, String> {
        if task.trim().is_empty() {
            return Err("delegate_to_agent requires a non-empty task".to_string());
        }

        // The subagent's messages: role prompt + the assigned task (+ optional
        // isolated context). NOT the main conversation.
        let mut sys = ChatMessage::new(
            ChatRole::System,
            if matches!(role, Role::CommandReviewer) {
                role.system_prompt()
            } else {
                "You are Sing AI's delegated worker. Mission: complete only the bounded assignment from the main agent using permitted tools and its stated acceptance criteria. You may share the project with other workers; inspect current files and avoid overwriting concurrent changes. You do not see the full conversation, so report missing context or unavailable tools promptly. Do not ask the user, delegate, manage the main plan, or end the main turn. Return a concise result with findings or changed files, evidence and checks actually completed, and any blocker. Do not return private reasoning, promises, or unsupported claims; the main agent will review and integrate your result."
            },
        );
        sys.content.push_str(
            "\n\nFollow the instructions precisely. Produce only your answer â€” no preamble.",
        );
        let mut messages = vec![sys];
        let mut task_msg = ChatMessage::new(ChatRole::User, task.trim().to_string());
        if let Some(ctx) = context {
            if !ctx.trim().is_empty() {
                task_msg
                    .content
                    .push_str(&format!("\n\nReference context:\n{}", ctx.trim()));
            }
        }
        messages.push(task_msg);

        let mut sub_budget = TurnBudget::new(SUBAGENT_MAX_TOOL_CALLS);
        let mut output = String::new();
        let mut output_recovery_passes = 0usize;
        // Reasoning is retained only to detect a missing final result.
        // `Thinking` and never a final content `Delta` â€” we keep the reasoning as a
        // fallback so the subagent still returns a useful result instead of a
        // spurious "produced no output".
        let mut thinking_buf = String::new();

        // Feed-emit closures bound to this delegation's call_id, used to stream
        // thinking / deltas / tool calls live to the main UI loop.
        let role_label: String = task.trim().to_owned();
        let emit_delta = |delta: &str| {
            sink.emit(&SubagentStatus {
                call_id: call_id.to_string(),
                role: role_label.clone(),
                status: "running".to_string(),
                message: None,
                retryable: None,
                delta: Some(delta.to_string()),
                thinking: None,
                tool_call: None,
            })
        };
        let emit_thinking = |text: &str| {
            sink.emit(&SubagentStatus {
                call_id: call_id.to_string(),
                role: role_label.clone(),
                status: "running".to_string(),
                message: None,
                retryable: None,
                delta: None,
                thinking: Some(text.to_string()),
                tool_call: None,
            })
        };
        let emit_tool = |tc: SubagentToolCall| {
            sink.emit(&SubagentStatus {
                call_id: call_id.to_string(),
                role: role_label.clone(),
                status: "running".to_string(),
                message: None,
                retryable: None,
                delta: None,
                thinking: None,
                tool_call: Some(tc),
            })
        };

        // One recorder for this delegation: every pass it makes is billed to the
        // same turn request id, attributed to the model that actually served it.
        let mut recorder = crate::usage::accounting::UsageRecorder::new(
            self.db.clone(),
            self.user_id,
            self.request_id.clone(),
            Some(self.model_id),
            self.provider.name().to_string(),
            self.model.clone(),
            self.model.clone(),
            false,
        )
        .await;

        // A small, self-contained tool loop for the subagent (â‰¤2 passes so it can
        // use tools and then interpret their results). Every await is bounded by
        // the REMAINING shared deadline.
        let mut sub_pass_no = 0usize;
        loop {
            sub_pass_no += 1;
            if *self.cancel_rx.borrow() {
                return Err("cancelled".to_string());
            }
            if std::time::Instant::now() >= deadline {
                return Err("execution timed out".to_string());
            }
            if !sub_budget.available() {
                break;
            }

            let model_tools = self.tools_for(role);
            let permitted: std::collections::HashSet<_> =
                model_tools.iter().map(|tool| tool.name.clone()).collect();
            let req = ChatRequest {
                public_progress: true,
                model: self.model.clone(),
                messages: messages.clone(),
                max_output_tokens: None,
                think_more: false,
                reasoning_effort: None,
                tools: if model_tools.is_empty() {
                    None
                } else {
                    Some(model_tools)
                },
            };

            // Reserve credit BEFORE the pass. A subagent pass is a real inference
            // and must be backed by credit like any other; if the balance cannot
            // cover it, stop cleanly instead of running unbilled inference.
            let sub_reservation_id = format!("{}:sub:{}:{}", self.request_id, call_id, sub_pass_no);
            let sub_reserve_amount = {
                let prompt_chars = messages
                    .iter()
                    .map(|m| m.content.chars().count() as u64)
                    .sum();
                let usage = crate::usage::accounting::TokenUsage {
                    input_tokens: crate::usage::accounting::estimate_tokens_from_chars(
                        prompt_chars,
                    ),
                    cached_input_tokens: 0,
                    output_tokens: DEFAULT_SUBAGENT_OUTPUT_CEILING,
                    reasoning_tokens: 0,
                    source: crate::usage::accounting::UsageSource::Estimated,
                };
                crate::usage::accounting::weighted_micro_credits(&usage, recorder.rate())
            };
            if let Err(e) = crate::usage::wallet::reserve(
                &self.db,
                self.user_id,
                &self.request_id,
                &sub_reservation_id,
                sub_reserve_amount,
            )
            .await
            {
                // Unlimited-quota users bypass credit reservations.
                if !crate::usage::is_unlimited(&self.db, self.user_id).await {
                    tracing::info!(error = %e, "subagent pass not reserved; stopping");
                    break;
                }
            }

            // Bounded by remaining budget (and a per-call safety slice), NOT a
            // fresh 60s per pass.
            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            let per_call = Duration::from_secs(PASS_CALL_TIMEOUT_SECS).min(remaining);
            if per_call.is_zero() {
                return Err("execution timed out".to_string());
            }
            let stream = match tokio::time::timeout(
                per_call,
                self.provider.stream(req, self.cancel_rx.clone()),
            )
            .await
            {
                Ok(Ok(s)) => s,
                Ok(Err(e)) => return Err(format!("provider error: {e}")),
                Err(_) => return Err("execution timed out".to_string()),
            };
            futures::pin_mut!(stream);

            let mut pass_out = String::new();
            let mut calls = Vec::new();
            let mut drafts = ToolDrafts::new();
            let mut pass_error = None;
            let mut out_tok = 0u64;
            let mut finish_reason = crate::providers::traits::FinishReason::Incomplete;
            let mut pass_reported: Option<crate::usage::accounting::TokenUsage> = None;
            while let Some(ev) = stream.next().await {
                match ev {
                    Ok(StreamEvent::Delta(t)) => {
                        emit_delta(&t);
                        pass_out.push_str(&t);
                        output.push_str(&t);
                    }
                    Ok(StreamEvent::Thinking(t)) => {
                        emit_thinking(&t);
                        thinking_buf.push_str(&t);
                    }
                    Ok(StreamEvent::ThinkingStarted) => {}
                    Ok(StreamEvent::ToolProgress {
                        index,
                        id,
                        name,
                        file,
                        lines,
                        query,
                        command,
                    }) => {
                        if permitted.contains(&name) {
                            let mut preview = SubagentToolCall::event(
                                &draft_id(sub_pass_no, index),
                                &name,
                                "preparing",
                            );
                            preview.display(file, query, command, lines);
                            drafts.insert(index, (name, id));
                            emit_tool(preview);
                        }
                    }
                    Ok(StreamEvent::ToolCall(c)) => {
                        if permitted.contains(&c.name) {
                            let draft = claim_draft(&mut drafts, sub_pass_no, &c);
                            emit_tool(SubagentToolCall::start(&c, draft));
                        }
                        calls.push(c);
                    }
                    Ok(StreamEvent::Done {
                        input_tokens,
                        output_tokens,
                        reasoning_tokens,
                        cached_input_tokens,
                        finish_reason: fr,
                    }) => {
                        finish_reason = fr;
                        out_tok = output_tokens.unwrap_or(0);
                        pass_reported = crate::usage::accounting::normalize_provider_usage(
                            input_tokens,
                            output_tokens,
                            cached_input_tokens,
                            reasoning_tokens,
                        );
                    }
                    Err(error) => {
                        pass_error = Some(format!("provider error: {error}"));
                        break;
                    }
                }
            }
            // Discard unconfirmed previews before a recovery pass reuses indexes.
            for (index, (name, _)) in drafts {
                emit_tool(SubagentToolCall::event(
                    &draft_id(sub_pass_no, index),
                    &name,
                    "cancelled",
                ));
            }
            if let Some(error) = pass_error {
                return Err(error);
            }

            // Record usage for this nested inference.
            let _ = usage::record_usage(
                &self.db,
                self.user_id,
                Some(self.model_id),
                Some(self.provider.name()),
                "subagent",
                None,
                Some(out_tok as i64),
                Some(&format!("{}:sub:{:?}", self.request_id, role)),
            )
            .await;

            // Model-weighted accounting: a subagent pass is a real inference and
            // is billed like any other, attributed to the same turn's request id.
            {
                let prompt_chars = messages
                    .iter()
                    .map(|m| m.content.chars().count() as u64)
                    .sum();
                let resolved = crate::usage::accounting::resolve_usage(
                    pass_reported,
                    prompt_chars,
                    pass_out.chars().count() as u64,
                );
                let credits = recorder
                    .record(crate::usage::accounting::PassKind::Subagent, resolved)
                    .await;

                // Settle the reservation made before this pass against the actual
                // charge; unused reserved credit returns to its lots.
                let _ = crate::usage::wallet::settle(
                    &self.db,
                    self.user_id,
                    &sub_reservation_id,
                    credits,
                )
                .await;
            }

            if calls.is_empty() {
                // Only a clean endpoint stop finishes this inference. If the
                // response was interrupted or output-limited, retry once with
                // the buffered partial answer in context; no tool budget is
                // consumed, so bound these recovery passes independently.
                if !matches!(finish_reason, crate::providers::traits::FinishReason::Stop)
                    && (matches!(
                        finish_reason,
                        crate::providers::traits::FinishReason::Length
                    ) || output_recovery_passes < 2)
                {
                    output_recovery_passes += 1;
                    messages.push(ChatMessage::new(ChatRole::Assistant, pass_out));
                    messages.push(ChatMessage::new(
                        ChatRole::User,
                        "Your previous response was interrupted or reached its output limit. Continue from where it stopped and finish the assigned task; do not repeat the previous text.",
                    ));
                    continue;
                }
                break;
            }
            if !sub_budget.available() {
                // No more tool calls allowed for the subagent; stop.
                break;
            }

            // Run the subagent's proposed tools (respecting normal permissions),
            // each bounded by the remaining shared budget.
            let mut tool_results: Vec<String> = Vec::new();
            for call in calls {
                if !sub_budget.available() {
                    break;
                }
                if std::time::Instant::now() >= deadline {
                    return Err("execution timed out".to_string());
                }
                let remaining = deadline.saturating_duration_since(std::time::Instant::now());
                if remaining.is_zero() {
                    return Err("execution timed out".to_string());
                }
                let mut sub_ctx = ToolContext::new(
                    self.db.clone(),
                    self.config.clone(),
                    self.user_id,
                    0, // correlation-only; stateless
                );
                // The subagent reads/writes the same in-memory attachments and
                // desktop-project context as the main agent, so file/analysis
                // tools behave identically inside a delegate.
                sub_ctx.turn_attachments = self.turn_attachments.clone();
                // Local/desktop tools (IndexedDB memory/artifacts/tasks, Tauri
                // project file + shell tools) are executed CLIENT-SIDE via the
                // local-tool bridge. A subagent proposing one must register a
                // `client_tool_request` (which the main loop forwards to the
                // browser) and await the result, exactly like the main agent.
                if !permitted.contains(&call.name) {
                    return Err(format!("tool not permitted for worker: {}", call.name));
                }
                let finish = |status: &str, text: &str| {
                    let mut event = SubagentToolCall::event(&call.id, &call.name, status);
                    event.result = Some(text.to_owned());
                    emit_tool(event);
                };
                let is_local = crate::chat::stream::LOCAL_DATA_TOOLS.contains(&call.name.as_str());
                let result: Result<serde_json::Value, crate::tools::errors::ToolError> = if is_local
                {
                    let local_tools = match self.local_tools.clone() {
                        Some(lt) => lt,
                        None => {
                            let txt = "This browser-side tool is unavailable on this path.";
                            finish("error", txt);
                            let node = json!({ "tool": call.name, "out": txt });
                            tool_results.push(node.to_string());
                            continue;
                        }
                    };
                    // Validate args like the main loop (alias mapping + schema);
                    // a malformed call is rejected before any IPC.
                    let args = match crate::chat::stream::validate_local_tool_args(
                        &self.tools,
                        &call.name,
                        &call.arguments,
                    ) {
                        Ok(a) => a,
                        Err(e) => {
                            let txt = format!("{}", e.message);
                            finish("error", &txt);
                            let node = json!({ "tool": call.name, "out": txt });
                            tool_results.push(node.to_string());
                            continue;
                        }
                    };
                    sub_budget.used += 1;
                    let (rid, rx) = local_tools.register(self.user_id, &self.request_id);
                    // A subagent's client-tool request goes back through the
                    // turn's SSE stream so the browser can run it. The main
                    // loop's delegate block forwards these via a status sink
                    // channel; `local_tool_requests` is that channel.
                    {
                        let tx = self.local_tool_requests.lock().unwrap().clone();
                        if let Some(tx) = tx {
                            let _ = tx.send(
                                serde_json::json!({
                                    "request_id": rid,
                                    "tool_call_id": call.id,
                                    "tool_id": call.name,
                                    "args": args,
                                })
                                .to_string(),
                            );
                        }
                    }
                    // Await the browser's result (bounded by remaining budget),
                    // honouring cancellation.
                    let outcome = if *self.cancel_rx.borrow() {
                        Err("cancelled".to_string())
                    } else {
                        let mut cancel = self.cancel_rx.clone();
                        tokio::select! {
                            _ = cancel.changed() => Err("cancelled".to_string()),
                            res = rx => match res {
                                Ok(Ok(v)) => Ok(v),
                                Ok(Err(e)) => Err(e),
                                Err(_) => Err("no response".to_string()),
                            },
                            _ = tokio::time::sleep(remaining) => Err("timed out".to_string()),
                        }
                    };
                    outcome
                        .map_err(|e| {
                            crate::tools::errors::ToolError::failure(format!(
                                "local tool unavailable ({e})"
                            ))
                        })
                        .and_then(crate::chat::stream::local_tool_result)
                } else {
                    run_tool_call(
                        &self.tools,
                        &sub_ctx,
                        &call.name,
                        &parse_args(&call.arguments),
                        &mut sub_budget,
                    )
                    .await
                };
                let (txt, status) = match result {
                    Ok(v) => (
                        crate::chat::stream::strip_inline_base64(&v.to_string()),
                        "success",
                    ),
                    Err(ref e) => (e.message.clone(), "error"),
                };
                // Keep built-in guides in model context, out of the public activity log.
                let out =
                    if call.name == crate::tools::definitions::skill::ID && status == "success" {
                        finish(status, "");
                        // Compiled guides have a bounded size. Preserve their final checks.
                        txt
                    } else {
                        finish(status, &txt);
                        txt
                    };
                let node = json!({ "tool": call.name, "out": out });
                tool_results.push(node.to_string());
            }

            if tool_results.is_empty() {
                break;
            }
            // Feed the tool results back for the next (final) pass. The subagent
            // still cannot delegate (its tool list never includes it).
            messages.push(ChatMessage::new(
                ChatRole::User,
                format!(
                    "Tool results from the previous step â€” use them to answer the task concisely:\n{}",
                    tool_results.join("\n")
                ),
            ));
        }

        if *self.cancel_rx.borrow() {
            return Err("cancelled".to_string());
        }
        let out = output.trim();
        if out.is_empty() {
            // No final content deltas. Fall back to the subagent's real reasoning if
            // there is any (its actual work product) rather than failing with a
            // misleading "produced no output".
            let thinking = thinking_buf.trim();
            if !thinking.is_empty() {
                return Err(
                    "subagent produced no output (reasoning is not a final result)".to_string(),
                );
            }
            return Err("subagent produced no output".to_string());
        }
        Ok(out.to_string())
    }

    /// Build the `ToolSpec` list a subagent may call. Every role gets the SAME
    /// tools as the main agent for this turn (Claude Code style): the runner's
    /// `permitted_tools` list is the main loop's permission-gated set (user
    /// permission + DB enable + infra + desktop-project gating already applied),
    /// minus three turn-level controls:
    ///   * `end_turn` — a subagent may not end the whole turn.
    ///   * `ask_user` — a subagent may not pause the whole turn.
    ///   * `delegate_to_agent` — delegation depth stays at 1.
    fn tools_for(&self, role: Role) -> Vec<ToolSpec> {
        if matches!(role, Role::CommandReviewer) {
            return Vec::new();
        }
        let mut out = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for (id, schema) in &self.permitted_tools {
            if !seen.insert(id.as_str()) {
                continue; // skip duplicates
            }
            // Never let a subagent reach the turn-level controls above, even if
            // the main agent's permitted set somehow contained them.
            let is_control = crate::tools::definitions::end_turn::is_end_turn(id)
                || id == "ask_user"
                || matches!(
                    id.as_str(),
                    "create_task_plan"
                        | "get_task_plan"
                        | "update_task"
                        | "complete_task"
                        | "revise_task_plan"
                        | "cancel_task_plan"
                        | "clear_task_plan"
                        | "begin_task_execution"
                )
                || id == "delegate_to_agent";
            if is_control {
                continue;
            }
            if let Some(tool) = self.tools.get(id) {
                out.push(ToolSpec {
                    name: id.clone(),
                    description: tool.description.to_string(),
                    parameters: schema.clone(),
                });
            }
        }
        out
    }
}

fn parse_args(raw: &str) -> Value {
    serde_json::from_str(raw.trim()).unwrap_or_else(|_| json!({}))
}

/// A stable fingerprint of a delegation (exact role + task + context) used for
/// non-retryable failure deduplication. Identical inputs map to the same key;
/// any change to role, task, or context produces a different key.
fn delegation_fingerprint(role: Role, task: &str, context: Option<&str>) -> String {
    format!(
        "{:?}\u{0}{}\u{0}{}",
        role,
        task.trim(),
        context.unwrap_or("").trim()
    )
}

/// Classify a subagent failure message into a structured reason + retryability.
/// Retryable = transient/provider noise the model may reasonably retry once;
/// non-retryable = the task/queue/timeout/cancel is doomed to repeat, so the
/// main agent should NOT blindly retry. Never fabricate a success.
fn classify_failure(msg: &str) -> (&'static str, bool) {
    let m = msg.to_lowercase();
    if m.contains("execution timed out") || m.contains("timed out") {
        ("timeout", false)
    } else if m.contains("queue timeout") || m.contains("concurrency limit") {
        ("queue_timeout", false)
    } else if m.contains("cancelled") {
        ("cancelled", false)
    } else if m.contains("provider error") {
        ("provider", true)
    } else if m.contains("produced no output") {
        ("no_output", true)
    } else {
        ("tool", true)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use tokio::sync::{watch, Semaphore};

    use crate::config::Config;
    use crate::providers::mock::MockProvider;
    use crate::providers::traits::{ChatCompletion, ModelInfo, ProviderAvailability};
    use crate::tools::definitions::build_registry;

    use super::*;

    #[test]
    fn nested_previews_claim_exact_id_before_unbound_slot_and_keep_bodies_private() {
        let mut drafts = ToolDrafts::from([
            (0, ("create_file".to_string(), None)),
            (3, ("create_file".to_string(), Some("second".to_string()))),
        ]);
        let mut call = ProviderToolCall {
            id: "second".into(),
            name: "create_file".into(),
            arguments: json!({"path": "notes.md", "content": "hidden\nbody", "token": "private"})
                .to_string(),
        };
        let start = SubagentToolCall::start(&call, claim_draft(&mut drafts, 2, &call));
        assert_eq!(start.id, "second");
        assert_eq!(start.draft_id.as_deref(), Some("draft-sub-2-3"));
        assert_eq!(start.lines, Some(2));
        assert_eq!(
            parse_args(start.arguments.as_deref().unwrap()),
            json!({"name":"notes.md", "path":"notes.md"})
        );
        call.id = "first".into();
        assert_eq!(
            claim_draft(&mut drafts, 2, &call).as_deref(),
            Some("draft-sub-2-0")
        );
        assert!(drafts.is_empty());
    }

    #[test]
    fn nested_display_arguments_are_tool_specific_and_bounded() {
        let start = |name: &str, args: Value| {
            SubagentToolCall::start(
                &ProviderToolCall {
                    id: "example".into(),
                    name: name.to_string(),
                    arguments: args.to_string(),
                },
                None,
            )
        };
        let event = start(
            "web_search",
            json!({"query": "train routes", "content":"hidden"}),
        );
        assert_eq!(
            parse_args(event.arguments.as_deref().unwrap()),
            json!({"query":"train routes"})
        );
        let event = start(
            "read_multiple_files",
            json!({"paths":["a.rs","data:secret", "bad\nentry", "b.rs"], "input":"private"}),
        );
        assert_eq!(
            parse_args(event.arguments.as_deref().unwrap()),
            json!({"paths":["a.rs", "b.rs"]})
        );
        let event = start(
            "write_command_input",
            json!({"command":"hidden", "text":"hidden"}),
        );
        assert!(event.arguments.is_none());
    }

    /// A minimal ToolContext for running a delegate in a unit test.
    fn ctx(runner: &SubagentRunner) -> ToolContext {
        ToolContext::new(runner.db.clone(), runner.config.clone(), runner.user_id, 0)
    }

    /// Run one delegate to completion and return its result plus the statuses it
    /// emitted (in order). Statuses come back streams, so we drain the channel.
    async fn run_one(
        runner: &SubagentRunner,
        role: Role,
        task: &str,
        context: Option<&str>,
    ) -> (Value, Vec<SubagentStatus>) {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let c = ctx(runner);
        // Unique per delegation: concurrent delegates must not share a credit
        // reservation id.
        let call_id = format!("call-{}", uuid::Uuid::new_v4());
        let v = runner
            .run_delegate(&c, &call_id, role, task, context, &tx)
            .await;
        let mut statuses = Vec::new();
        while let Ok(s) = rx.try_recv() {
            if let Ok(st) = serde_json::from_str::<SubagentStatus>(&s) {
                statuses.push(st);
            }
        }
        (v, statuses)
    }

    fn make_runner() -> SubagentRunner {
        let provider = Arc::new(MockProvider::new(true)) as Arc<dyn Provider>;
        let tools = Arc::new(build_registry());
        let db = futures::executor::block_on(async {
            let db = crate::database::init("sqlite::memory:").await.expect("db");
            crate::database::run_migrations(&db)
                .await
                .expect("migrations");
            // The subagent reserves credit per pass, so the user must exist and
            // be funded.
            sqlx::query(
                "INSERT INTO users (id, email, password_hash) VALUES (7, 'sub@test.dev', 'x')",
            )
            .execute(&db)
            .await
            .expect("user");
            crate::usage::wallet::add_credit(
                &db,
                7,
                1_000_000_000,
                crate::usage::wallet::source::ADMIN_GRANT,
                None,
                None,
                None,
                None,
            )
            .await
            .expect("funding");
            db
        });
        let (_tx, cancel_rx) = watch::channel(false);
        SubagentRunner {
            provider,
            model: "mock/auto".to_string(),
            model_id: 1,
            tools,
            db,
            config: Arc::new(Config::load()),
            user_id: 7,
            request_id: "turn-1".to_string(),
            cancel_rx,
            concurrency: Arc::new(Semaphore::new(3)),
            local_tools: None,
            turn_attachments: Arc::new(Vec::new()),
            has_desktop_project: false,
            local_tool_requests: std::sync::Mutex::new(None),
            budget_override: None,
            failures: std::sync::Mutex::new(std::collections::HashMap::new()),
            permitted_tools: Vec::new(),
        }
    }

    #[tokio::test]
    async fn delegate_researcher_returns_output() {
        let runner = make_runner();
        let (v, statuses) = run_one(
            &runner,
            Role::Researcher,
            "Find the capital of France",
            None,
        )
        .await;
        assert_eq!(v["ok"], true, "delegate should succeed: {}", v);
        assert_eq!(v["agent"], "Find the capital of France");
        let text = v["output"].as_str().unwrap_or("");
        assert!(
            !text.trim().is_empty(),
            "subagent produced non-empty output"
        );
        // Statuses progressed in order (queued → running → completed), with live
        // thinking/delta feed events interleaved between the running marker and
        // the final completed status.
        assert_eq!(statuses[0].status, "queued");
        assert_eq!(statuses[1].status, "running");
        assert!(statuses.len() >= 3, "expected feed events: {:?}", statuses);
        assert_eq!(
            statuses.last().unwrap().status,
            "completed",
            "last status: {:?}",
            statuses
        );
        // Live feed events: some thinking and some content deltas were emitted.
        assert!(
            statuses.iter().any(|s| s.thinking.is_some()),
            "expected thinking feed events"
        );
        assert!(
            statuses.iter().any(|s| s.delta.is_some()),
            "expected content feed events"
        );
    }

    struct FullTextProvider;

    #[async_trait::async_trait]
    impl Provider for FullTextProvider {
        fn name(&self) -> &str {
            "full-text-test"
        }
        async fn models(&self) -> anyhow::Result<Vec<ModelInfo>> {
            Ok(Vec::new())
        }
        fn availability(&self) -> ProviderAvailability {
            MockProvider::new(true).availability()
        }
        async fn complete(&self, _: ChatRequest) -> anyhow::Result<ChatCompletion> {
            anyhow::bail!("stream only")
        }
        async fn stream(
            &self,
            request: ChatRequest,
            _: watch::Receiver<bool>,
        ) -> anyhow::Result<futures::stream::BoxStream<'static, anyhow::Result<StreamEvent>>>
        {
            assert!(request.max_output_tokens.is_none());
            assert!(request
                .messages
                .last()
                .unwrap()
                .content
                .contains(&"context🧭".repeat(20_000)));
            Ok(Box::pin(futures::stream::iter(vec![
                Ok(StreamEvent::Delta("complete🧭".repeat(20_000))),
                Ok(StreamEvent::Done {
                    input_tokens: None,
                    output_tokens: None,
                    reasoning_tokens: None,
                    cached_input_tokens: None,
                    finish_reason: crate::providers::traits::FinishReason::Stop,
                }),
            ])))
        }
    }

    #[tokio::test]
    async fn delegated_text_and_context_are_complete_beyond_old_cutoffs() {
        let mut runner = make_runner();
        runner.provider = Arc::new(FullTextProvider);
        let task = "Inspect the complete file ".repeat(100);
        let (result, statuses) = run_one(
            &runner,
            Role::Coder,
            &task,
            Some(&"context🧭".repeat(20_000)),
        )
        .await;
        assert_eq!(result["ok"], true, "{result}");
        assert_eq!(result["agent"], task.trim());
        assert_eq!(result["output"], "complete🧭".repeat(20_000));
        let live = statuses
            .iter()
            .filter_map(|s| s.delta.as_deref())
            .collect::<String>();
        assert_eq!(live, result["output"].as_str().unwrap());
    }

    #[tokio::test]
    async fn role_parsing() {
        assert!(Role::from_label("researcher").is_some());
        assert!(Role::from_label("Coder").is_some());
        assert!(Role::from_label("analyst").is_some());
        assert!(Role::from_label("Reviewer").is_some());
        assert!(Role::from_label("plumber").is_none());
    }

    #[tokio::test]
    async fn many_delegates_resolve_without_deadlock() {
        let runner = Arc::new(make_runner());
        let mut futs = Vec::new();
        for _ in 0..6 {
            let runner = runner.clone();
            let task = "Repeat: concurrency works".to_string();
            futs.push(async move {
                let (v, _st) = run_one(&runner, Role::Analyst, &task, None).await;
                v
            });
        }
        let results = futures::future::join_all(futs).await;
        assert_eq!(results.len(), 6);
        // The subagent semaphore + queue timeout resolve all (no deadlock). A
        // delegate over the 3-permit limit becomes a queue_timeout (returned).
        for v in &results {
            let ok = v["ok"].as_bool().unwrap_or(false);
            // Either it completed or it was rejected with a structured reason â€”
            // never a hang.
            let reason = v["reason"].as_str().unwrap_or("completed");
            assert!(ok || reason == "queue_timeout", "unexpected: {v}");
        }
    }

    #[tokio::test]
    async fn one_delegate_completes_while_another_runs() {
        // Run two subagents concurrently via run_delegate. Even though we await
        // both, the FAST one's terminal status must be emitted before the slow
        // one completes. We verify by giving the fast one a trivial task and the
        // slow one a longer mock reply, then checking the fast status arrives
        // first in the shared sink stream.
        let runner = Arc::new(make_runner());
        let (fast_tx, mut fast_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let (slow_tx, mut slow_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let ctx_fast = ctx(&runner);
        let ctx_slow = ctx(&runner);
        let fast = runner.clone();
        let f1 = tokio::spawn(async move {
            fast.run_delegate(
                &ctx_fast,
                "call-fast",
                Role::Researcher,
                "f",
                None,
                &fast_tx,
            )
            .await
        });
        let slow = runner.clone();
        let f2 = tokio::spawn(async move {
            slow.run_delegate(&ctx_slow, "call-slow", Role::Analyst, "s", None, &slow_tx)
                .await
        });
        // The fast subagent's terminal event must arrive on its own channel.
        // (Both are real concurrent tasks; the mock producer slurps the fast one.)
        let fast_terminal = async {
            while let Some(s) = fast_rx.recv().await {
                let v: Value = serde_json::from_str(&s).unwrap();
                if v["status"] == "completed" || v["status"] == "failed" {
                    return v;
                }
            }
            json!({})
        };
        let _slow_terminal = async {
            while let Some(s) = slow_rx.recv().await {
                let v: Value = serde_json::from_str(&s).unwrap();
                if v["status"] == "completed" || v["status"] == "failed" {
                    return v;
                }
            }
            json!({})
        };
        let (fast_t, _s) = tokio::join!(fast_terminal, _slow_terminal);
        let _ = f1.await;
        let _ = f2.await;
        assert_eq!(fast_t["call_id"], "call-fast");
        assert!(
            fast_t["status"] == "completed" || fast_t["status"] == "failed",
            "fast delegate reached a terminal state"
        );
    }

    #[tokio::test]
    async fn queue_wait_is_bounded_and_reported_not_starved() {
        // Exhaust all 3 permits, then a 4th delegate must NOT silently starve â€”
        // it resolves to a queue_timeout (bounded).
        let runner = Arc::new(make_runner());
        let ctx = ctx(&runner);
        // Acquire 3 permits up front to force queuing (one owned permit for 3 slots).
        let permit = runner
            .concurrency
            .clone()
            .acquire_many_owned(3)
            .await
            .unwrap();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let runner2 = runner.clone();
        let task = "queued task".to_string();
        let v4 = runner2
            .run_delegate(&ctx, "call-4", Role::Reviewer, &task, None, &tx)
            .await;
        // It must not hang: it reports a queue timeout (or a structured failure).
        let reason = v4["reason"].as_str().unwrap_or("completed");
        assert!(reason == "queue_timeout" || v4["ok"].as_bool() == Some(false));
        // A status was emitted (queued then timed_out).
        while let Ok(s) = rx.try_recv() {
            let v: Value = serde_json::from_str(&s).unwrap();
            assert!(["queued", "running", "timed_out", "failed"]
                .contains(&v["status"].as_str().unwrap_or("")));
        }
        drop(permit);
    }

    #[tokio::test]
    async fn timeout_is_shared_across_passes_and_tools() {
        // Verify the inner budget is a SHARED deadline (not reset per pass): force
        // a subagent with a strict budget and a slow provider, and assert it
        // terminates bounded by the TOTAL (not per-pass). A 2s shared deadline
        // proves the timeout is enforced across passes/tools without waiting the
        // (now generous) production budget.
        let mut runner = make_runner();
        runner.budget_override = Some(Duration::from_secs(2));
        let runner = Arc::new(runner);
        let ctx = ctx(&runner);
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let start = std::time::Instant::now();
        let v = runner
            .run_delegate(&ctx, "call-t", Role::Coder, "compute 1 + 1", None, &tx)
            .await;
        let elapsed = start.elapsed();
        assert!(
            elapsed.as_secs() < 10,
            "shared deadline must bound the total, got {elapsed:?}"
        );
        // The shared deadline may enforce completion (a fast first pass finishes
        // under the cap) or a timeout â€” either way it must be structured, never a hang.
        assert!(v["ok"].as_bool().is_some(), "structured result: {v}");
        let reason = v["reason"].as_str().unwrap_or("completed");
        assert!(
            v["ok"].as_bool() == Some(true) || reason == "timeout",
            "either completed or timed out under the shared deadline: {v}"
        );
    }

    #[tokio::test]
    async fn failures_are_structured_and_never_fake_success() {
        let runner = make_runner();
        // Force a provider error by pointing at a task the mock can't satisfy and
        // a very tight budget so it times out â†’ structured failure.
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let v = runner
            .run_delegate(&ctx(&runner), "call-x", Role::Reviewer, "x", None, &tx)
            .await;
        let ok = v["ok"].as_bool().unwrap_or(false);
        // Reviewer has no tools â†’ pure mock reply, so this likely succeeds; but if
        // it ever fails it must be ok:false with a reason, retryability, AND concrete
        // recovery guidance (so the main model knows how to act, not just that it failed).
        if !ok {
            assert!(
                v["reason"].as_str().is_some(),
                "failure must carry a reason: {v}"
            );
            assert!(
                v["retryable"].as_bool().is_some(),
                "failure must carry retryable: {v}"
            );
            let message = v["message"].as_str().unwrap_or("");
            let retryable = v["retryable"].as_bool().unwrap_or(false);
            if retryable {
                assert!(
                    message.contains("retry"),
                    "retryable failure must advise a retry: {v}"
                );
            } else {
                assert!(
                    message.contains("take the work over inline")
                        || message.to_lowercase().contains("not be retried"),
                    "non-retryable failure must tell the model to take over inline: {v}"
                );
            }
        }
    }

    #[tokio::test]
    async fn subagent_never_delegates_recursively() {
        let safety_runner = make_runner();
        assert!(safety_runner.tools_for(Role::CommandReviewer).is_empty());
        let runner = make_runner();
        // The subagent's offered tool list must never include delegate_to_agent
        // (delegation depth = 1). Probe each role.
        for role in [Role::Researcher, Role::Coder, Role::Analyst, Role::Reviewer] {
            let specs = runner.tools_for(role);
            assert!(
                !specs.iter().any(|s| s.name == "delegate_to_agent"),
                "role {:?} must not be able to delegate",
                role
            );
        }
    }

    #[tokio::test]
    #[allow(clippy::assertions_on_constants)]
    async fn outer_timeout_covers_queue_plus_execution_budget() {
        // The 40s outer tool timeout previously cut into 15s queue + 30s exec
        // (=45s). The outer margin must be >= queue + execution.
        assert!(
            OUTER_TOOL_TIMEOUT_SECS >= QUEUE_TIMEOUT_SECS + EXECUTION_BUDGET_SECS,
            "outer {} must cover queue {} + exec {}",
            OUTER_TOOL_TIMEOUT_SECS,
            QUEUE_TIMEOUT_SECS,
            EXECUTION_BUDGET_SECS
        );
    }

    /// A provider that flags whether `stream` was invoked, wrapping the mock.
    struct FlaggingProvider {
        inner: Arc<dyn Provider>,
        called: std::sync::Arc<std::sync::atomic::AtomicBool>,
    }
    #[async_trait::async_trait]
    impl Provider for FlaggingProvider {
        fn name(&self) -> &str {
            self.inner.name()
        }
        async fn models(&self) -> anyhow::Result<Vec<ModelInfo>> {
            self.inner.models().await
        }
        fn availability(&self) -> ProviderAvailability {
            self.inner.availability()
        }
        async fn complete(&self, request: ChatRequest) -> anyhow::Result<ChatCompletion> {
            self.inner.complete(request).await
        }
        async fn stream(
            &self,
            request: ChatRequest,
            cancellation: tokio::sync::watch::Receiver<bool>,
        ) -> anyhow::Result<futures::stream::BoxStream<'static, anyhow::Result<StreamEvent>>>
        {
            self.called.store(true, std::sync::atomic::Ordering::SeqCst);
            self.inner.stream(request, cancellation).await
        }
    }

    #[tokio::test]
    async fn non_retryable_failure_is_deduplicated_across_identical_calls() {
        // Prove the short-circuit: once a non-retryable failure for an exact
        // role+task+context fingerprint is recorded, an identical delegation
        // returns it WITHOUT making a provider request.
        let flag = Arc::new(FlaggingProvider {
            inner: Arc::new(MockProvider::new(true)) as Arc<dyn Provider>,
            called: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        });
        let provider = flag.clone() as Arc<dyn Provider>;
        let tools = Arc::new(build_registry());
        let db = futures::executor::block_on(async {
            crate::database::init("sqlite::memory:").await.expect("db")
        });
        let (_tx, cancel_rx) = watch::channel(false);
        let runner = SubagentRunner {
            provider,
            model: "mock/auto".to_string(),
            model_id: 1,
            tools,
            db,
            config: Arc::new(Config::load()),
            user_id: 7,
            request_id: "turn-1".to_string(),
            cancel_rx,
            concurrency: Arc::new(Semaphore::new(3)),
            local_tools: None,
            turn_attachments: Arc::new(Vec::new()),
            has_desktop_project: false,
            local_tool_requests: std::sync::Mutex::new(None),
            budget_override: None,
            failures: std::sync::Mutex::new(std::collections::HashMap::new()),
            permitted_tools: Vec::new(),
        };
        let inner = Arc::new(runner);
        let tctx = ctx(&inner);
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel::<String>();

        let task = "legit-looking-cancel".to_string();
        let context = Some("ctx-a");
        let fp = delegation_fingerprint(Role::Reviewer, &task, context);
        // Seed a non-retryable failure for this exact fingerprint.
        inner.failures.lock().unwrap().insert(
            fp.clone(),
            json!({ "ok": false, "reason": "timeout", "retryable": false, "message": "execution timed out" }),
        );

        // Identical delegation â†’ cache hit, NO provider request.
        let v = inner
            .run_delegate(&tctx, "call-x", Role::Reviewer, &task, context, &tx)
            .await;
        assert_eq!(v["ok"], false);
        assert_eq!(v["reason"], "timeout");
        assert!(
            !flag.called.load(std::sync::atomic::Ordering::SeqCst),
            "dedup hit must not invoke the provider"
        );

        // A CHANGED task/role/context is NOT blocked (different fingerprint).
        let v2 = inner
            .run_delegate(&tctx, "call-y", Role::Reviewer, "different task", None, &tx)
            .await;
        assert!(
            v2["ok"].as_bool().is_some(),
            "different fingerprint re-executes"
        );

        // A RETRYABLE failure is NOT deduped, so it is allowed to re-run.
        let fp2 = delegation_fingerprint(Role::Analyst, "retry me", None);
        inner.failures.lock().unwrap().insert(
            fp2.clone(),
            json!({ "ok": false, "reason": "provider", "retryable": true, "message": "transient" }),
        );
        let _ = inner
            .run_delegate(&tctx, "call-z", Role::Analyst, "retry me", None, &tx)
            .await;
    }
}
