//! The streaming generator: turns a user request into an SSE response.
//!
//! Responsibilities (all coordinated here so the route handler stays thin):
//!   - Persist the user message and the (eventual) assistant message.
//!   - Authorize the model + provider.
//!   - Reserve a usage slot; refund if the upstream never accepted the request.
//!   - Drive the **multi-step tool loop**: when the model proposes tool calls
//!     (up to [`MAX_TOOL_CALLS`] per turn), execute them server-side through the
//!     registered tool registry and feed the results back so the model can
//!     continue — all while streaming every step to the client.
//!   - Record usage events (initiated / success / failed / cancelled).

use std::sync::Arc;

use axum::response::sse::Event;
use futures::{Stream, StreamExt};
use sqlx::SqlitePool;
use tokio::sync::watch;

use crate::chat::service::ChatService;
use crate::config::Config;
use crate::errors::ApiError;
use crate::models::authorize_and_resolve_provider;
use crate::providers::traits::{
    ChatMessage, ChatRequest, ChatRole, ProviderToolCall, StreamEvent, ToolSpec,
};
use crate::providers::ProviderRegistry;
use crate::tools::executor::run_tool_call;
use crate::tools::registry::{ToolContext, ToolRegistry, TurnBudget};
use crate::usage::{self, Outcome};

/// Maximum number of sequential tool calls a single user turn may trigger.
const MAX_TOOL_CALLS: usize = 5;

/// Very generous tool budget for HIGH/ULTRA effort turns — allows a long,
/// self-directed agent loop (call tools, think, call more) to run "as long as it
/// needs" without being cut off mid-work. High but not unbounded (anti-runaway).
const MAX_TOOL_CALLS_HIGH: usize = 60;
/// Tool budget for MEDIUM effort (still generous, bounded).
const MAX_TOOL_CALLS_MEDIUM: usize = 30;

/// Maximum subagent delegations per turn, default (LOW/UNSET). Kept SEPARATE from
/// the regular tool budget so a subagent-heavy workflow cannot exhaust it.
const MAX_SUBAGENT_CALLS_PER_TURN: usize = 12;
/// Subagent delegations for HIGH/ULTRA effort.
const MAX_SUBAGENT_CALLS_PER_TURN_HIGH: usize = 40;
/// Subagent delegations for MEDIUM effort.
const MAX_SUBAGENT_CALLS_PER_TURN_MEDIUM: usize = 20;

/// Bound on the ULTRA self-check/refine loop. Generous so a high-effort (ULTRA)
/// agent can review/refine its answer until satisfied, while still terminating.
const ULTRA_MAX_PASSES: usize = 8;

/// Extra provider passes the ULTRA verification stage may spend actually running
/// the tools it asks for (recompute a number, re-check a fact) before it must
/// produce its verified answer. Bounded so verification can never run away.
const ULTRA_VERIFY_TOOL_PASSES: usize = 2;

/// A stage's restated answer is only adopted when it is a plausible replacement
/// for the current answer. A drastically shorter reply (e.g. "Everything checks
/// out.") is a meta-comment, not an answer, and must never replace real content.
const ULTRA_MIN_REPLACEMENT_RATIO: f64 = 0.25;
/// A replacement at least this long is always accepted, so a genuinely concise
/// corrected answer is never discarded just for being shorter than the original.
const ULTRA_MIN_REPLACEMENT_CHARS: usize = 120;

/// ULTRA verification prompt. The answer under review is already the last
/// assistant turn, so the model inspects it rather than being asked to reprint it.
const ULTRA_VERIFY_PROMPT: &str =
    "ULTRA verification: carefully verify the key results in the answer \
     above. Re-check any number, computation, fact, or quoted source with a tool \
     (calculator/web_search/analyze) if useful. If you find an error, correct it. \
     Reply with the verified final answer only (no preamble, no commentary).";

/// ULTRA review prompt. Same contract: improve in place, never narrate.
const ULTRA_REVIEW_PROMPT: &str =
    "Carefully review the assistant answer above. Look for errors, gaps, \
     unclear wording or missed requirements. Reply with an IMPROVED final answer \
     only (no preamble). If it is already correct and complete, reply with it \
     verbatim.";

/// Base system prompt for every turn. This is the highest-leverage steering text
/// in the system — it must prime the model to (a) use tools instead of guessing,
/// (b) activate the right capability group before using a gated tool, and (c) NEVER
/// claim to have done work it did not actually perform. Designed concise but
/// explicit; simple questions should still get simple answers. Kept as ONE shared
/// constant so every seeding site (stateless / persisted / empty-history) uses the
/// same string.
const BASE_SYSTEM_PROMPT: &str = concat!(
    "You are Sing AI, a helpful assistant. Use the tools available to you to answer ",
    "accurately instead of guessing from memory.\n",
    "\n",
    "Tools & capabilities:\n",
    "- A small set of tools is always available. Additional capabilities are grouped ",
    "and gated: if the request needs a gated capability, call activate_capabilities ",
    "with the matching group name first, then USE the tool it unlocks in the same turn. ",
    "Do not merely activate a group and stop — actually run the tool.\n",
    "- delegate_to_agent lets you hand independent, non-trivial subtasks (research/code/",
    "analysis/review) to a specialist subagent. Use it to parallelize work that is ",
    "self-contained; do trivial steps yourself. Never fabricate what a subagent returned.\n",
    "\n",
    "Doing work vs. promising it:\n",
    "- NEVER claim in prose that you did something (searched, computed, created a ",
    "document, updated a task, delegated) unless you ACTUALLY called the tool that did it.\n",
    "- If you say you will do a step, keep going and call the tool; a plan or announcement ",
    "is not a result.\n",
    "\n",
    "Keep answers helpful and proportioned: a simple question deserves a simple, direct ",
    "answer; use tools and delegation only when they genuinely improve the answer."
);

/// Per-mode APPROACH guidance injected as a System message at the start of the
/// tool loop. Each mode changes HOW the agent approaches the request — not just the
/// model's reasoning effort. Kept concise and coachable; all modes keep simple
/// questions fast (never force tools/delegation when unneeded).
pub fn effort_mode_instruction(level: Option<&str>) -> &'static str {
    match level {
        Some("low") => {
            "Effort mode: LOW. Prioritize speed. Do NOT plan extensively, do NOT call \
             unnecessary tools, and do NOT delegate. Answer directly with minimal tool \
             use unless a tool is clearly required. If the question is simple, just answer."
        }
        Some("medium") => {
            "Effort mode: MEDIUM (balanced). Use tools when they genuinely improve the \
             answer, and verify important results (e.g. double-check a key number or a \
             claim you relied on). Skip delegation for anything you can do inline. Answer \
             directly when a tool is unnecessary."
        }
        Some("high") => {
            "Effort mode: HIGH (thorough). For non-trivial requests, briefly plan your \
             approach, research with web_search where it adds value, and use parallel \
             delegation for clearly independent subtasks. Verify important results before \
             answering. A simple question still gets a direct answer."
        }
        Some("ultra") => {
            "Effort mode: ULTRA (multi-stage). For a non-trivial request: (1) first produce \
             a short numbered PLAN of the steps (only if the request actually needs \
             multiple steps — a simple question gets a direct answer); (2) EXECUTE each \
             step, using tools, subagents, and the task engine as needed; (3) VERIFY your \
             key results (re-check numbers/facts with a tool when useful); (4) give a final \
             concise answer. Work through steps systematically; never skip a promised step."
        }
        _ => "",
    }
}

/// How long the SSE stream waits for the browser to post a local-data tool result
/// before treating the call as failed and continuing. A healthy same-origin
/// IndexedDB round-trip resolves in well under a second; a generous-but-short cap
/// prevents a dead/mis-fired local tool from freezing the whole turn (and the
/// user's generating indicator) for many seconds. See the tool-loop wait below.
const LOCAL_TOOL_AWAIT_SECS: u64 = 8;

/// When the tool budget runs out, only run an extra "answer directly" pass if the
/// accumulated output is empty or a short intro (< this many chars). If the model
/// already produced a real answer, skip the needless extra provider round-trip.
const CONCLUDING_PASS_MIN_CHARS: usize = 60;

/// Tools whose data lives in the browser's IndexedDB (personal memory,
/// conversation search, historical message retrieval). On the STATELESS path these
/// are executed client-side via the local-data tool bridge (`client_tool_request`
/// / `POST /api/chat/tool-result`), never server-side.
const LOCAL_DATA_TOOLS: &[&str] = &[
    "personal_memory",
    "conversation_search",
    "historical_message_retrieval",
    // Task-management tools (Phase 4B): executed client-side against the local
    // taskPlans store; never persisted server-side.
    "create_task_plan",
    "get_task_plan",
    "update_task",
    "complete_task",
    "revise_task_plan",
    "cancel_task_plan",
    // Execution contract (execution reliability): registers the turn-scoped scope
    // of work the user asked to perform; executed client-side too.
    "begin_task_execution",
    // Persistent document workspace: create / read / edit documents (HTML,
    // Markdown, text) stored in the browser so the agent + subagents collaborate.
    "create_document",
    "read_document",
    "edit_document",
];

/// Request payload from the frontend for a generation.
#[derive(Debug)]
pub struct GenerateRequest {
    pub conversation_id: i64,
    pub model: String, // "provider/identifier"
    /// The model the CLIENT asked for (`auto` or an explicit user-facing name).
    /// Kept so an Auto-routed charge can be attributed to the real model while
    /// still recording what was requested.
    pub requested_model: String,
    /// Whether `requested_model` was `auto` and the server picked the model.
    pub auto_routed: bool,
    pub content: String,
    /// Ask the model to reason ("think") more before answering (legacy boolean).
    pub think_more: bool,
    /// Provider reasoning effort: "low" | "medium" | "high" | "ultra".
    pub reasoning_effort: Option<String>,
    /// Validated attachments accompanying this message (for tool analysis).
    pub attachments: Vec<GenerateAttachment>,
    /// An owned semaphore permit held while attachments are in flight, bounding
    /// concurrent in-memory upload buffer memory. Released when the request drops.
    pub upload_permit: Option<tokio::sync::OwnedSemaphorePermit>,
}

/// A validated upload, held in memory only for the duration of one request turn.
/// Bytes are decoded from the request, bounded by request/body limits, and
/// dropped as soon as the turn's stream ends — never persisted to SQLite, disk,
/// logs, caches or backups.
#[derive(Debug, Clone)]
pub struct GenerateAttachment {
    pub name: String,
    pub mime: String,
    /// Decoded bytes, already validated (MIME allowlist + size cap) upstream.
    pub bytes: Vec<u8>,
}

/// A full-featured generator bound to shared state.
pub struct Generator {
    pub db: SqlitePool,
    pub config: Arc<Config>,
    pub providers: Arc<ProviderRegistry>,
    pub tools: Arc<ToolRegistry>,
    /// Pending client-side local-data tool requests (Part 1 bridge).
    pub local_tools: Arc<crate::chat::local_tool::LocalToolState>,
}

impl Generator {
    pub fn new(
        db: SqlitePool,
        config: Arc<Config>,
        providers: Arc<ProviderRegistry>,
        tools: Arc<ToolRegistry>,
        local_tools: Arc<crate::chat::local_tool::LocalToolState>,
    ) -> Self {
        Generator {
            db,
            config,
            providers,
            tools,
            local_tools,
        }
    }

    /// Produce an SSE event stream for a generation.
    ///
    /// `cancel_rx` is a watch receiver that flips to `true` when the client
    /// disconnects, propagating cancellation upstream.
    pub async fn stream(
        &self,
        user_id: i64,
        req: GenerateRequest,
        cancel_rx: watch::Receiver<bool>,
    ) -> Result<impl Stream<Item = Result<Event, std::convert::Infallible>>, ApiError> {
        let chat = ChatService::new(self.db.clone());

        // 1. Validate + persist the user message (ownership-checked). An
        //    image-only send has no text but carries attachments, which is valid.
        if req.content.trim().is_empty() && req.attachments.is_empty() {
            return Err(ApiError::bad_request("message cannot be empty"));
        }
        let _user_msg = chat
            .add_message(
                user_id,
                req.conversation_id,
                "user",
                &req.content,
                None,
                None,
                None,
                None,
            )
            .await?;

        // Attachments are NOT persisted. Their bytes live only in `req.attachments`
        // (in RAM, already size/type-limited) and are threaded to tools for the
        // duration of this turn, then dropped with the `GenerateRequest`.

        // 2. Authorize model + resolve provider.
        let (model, provider) =
            authorize_and_resolve_provider(&self.db, &self.providers, user_id, &req.model).await?;

        // 3. Reserve a usage slot.
        let reservation = usage::begin_generation(&self.db, user_id).await?;
        let request_id = reservation.request_id.clone();

        usage::record_usage(
            &self.db,
            user_id,
            Some(model.id),
            Some(&model.provider),
            "initiated",
            None,
            None,
            Some(&request_id),
        )
        .await?;

        // Whether this model is allowed to call tools. Only models whose catalog
        // advertised `supports_tools` get tool schemas + the loop.
        let model_supports_tools = model.supports_tools;
        // Whether this model accepts image input (vision) — gates forwarding
        // image attachments as media parts to the provider.
        let model_supports_images = serde_json::from_str::<Vec<String>>(&model.input_modalities)
            .map(|m| m.iter().any(|x| x == "image"))
            .unwrap_or(false);

        // 4. Create a placeholder assistant message row (updated as we stream);
        //    every pass' content accumulates into this single assistant message.
        let assistant_msg = chat
            .add_message(
                user_id,
                req.conversation_id,
                "assistant",
                "",
                Some(model.id),
                Some(&model.provider),
                None,
                None,
            )
            .await?;

        // 5. Drive the tool loop, emitting SSE for every pass.
        let sse = run_tool_loop(
            self.db.clone(),
            self.config.clone(),
            self.tools.clone(),
            self.local_tools.clone(),
            user_id,
            req.conversation_id,
            req.model.clone(),
            req.reasoning_effort.clone(),
            provider.name().to_string(),
            provider.clone(),
            model.id,
            model.display_name.clone(),
            model_supports_tools,
            model_supports_images,
            request_id,
            assistant_msg.id,
            cancel_rx,
            req.attachments,
            None, // legacy: context read from DB
            true, // legacy: persist assistant content
            req.requested_model.clone(),
            req.auto_routed,
        );

        Ok(sse)
    }

    /// Stateless inference: run the tool loop from a caller-supplied conversation
    /// context (IndexedDB-backed, local-first) WITHOUT persisting any conversation
    /// or message content to SQLite. Usage/quota accounting is still recorded.
    ///
    /// `context` is the prior message history (role + content). The current user
    /// message is `req.content`. Attachments are in-memory only.
    pub async fn stream_stateless(
        &self,
        user_id: i64,
        req: GenerateRequest,
        context: Vec<ChatMessage>,
        cancel_rx: watch::Receiver<bool>,
    ) -> Result<impl Stream<Item = Result<Event, std::convert::Infallible>>, ApiError> {
        // Validate the incoming context (roles + bounded size) before proceeding.
        if context.len() > 100 {
            return Err(ApiError::bad_request("conversation context is too large"));
        }
        for m in &context {
            match m.role {
                ChatRole::User | ChatRole::Assistant => {}
                // Client context is never allowed to inject trusted system
                // instructions (summaries/instructions are sent as user/assistant).
                _ => return Err(ApiError::bad_request("invalid message role in context")),
            }
            if m.content.len() > 1_000_000 {
                return Err(ApiError::bad_request("context message too large"));
            }
        }
        if req.content.trim().is_empty() && req.attachments.is_empty() {
            return Err(ApiError::bad_request("message cannot be empty"));
        }

        // Authorize model + resolve provider (server-authoritative).
        let (model, provider) =
            authorize_and_resolve_provider(&self.db, &self.providers, user_id, &req.model).await?;

        // Reserve a usage slot + record initiation (operational, not conversation data).
        let reservation = usage::begin_generation(&self.db, user_id).await?;
        let request_id = reservation.request_id.clone();
        usage::record_usage(
            &self.db,
            user_id,
            Some(model.id),
            Some(&model.provider),
            "initiated",
            None,
            None,
            Some(&request_id),
        )
        .await?;

        let model_supports_tools = model.supports_tools;
        let model_supports_images = serde_json::from_str::<Vec<String>>(&model.input_modalities)
            .map(|m| m.iter().any(|x| x == "image"))
            .unwrap_or(false);

        // The client supplies prior context; the CURRENT user message is
        // `req.content`. Append it as the final user turn so the model and tools
        // actually see this turn's message (it isn't in the persisted context).
        let mut full_context = context;
        if !req.content.trim().is_empty() {
            full_context.push(ChatMessage::new(ChatRole::User, &req.content));
        }

        let sse = run_tool_loop(
            self.db.clone(),
            self.config.clone(),
            self.tools.clone(),
            self.local_tools.clone(),
            user_id,
            req.conversation_id, // used for tool context correlation only; not persisted
            req.model.clone(),
            req.reasoning_effort.clone(),
            provider.name().to_string(),
            provider.clone(),
            model.id,
            model.display_name.clone(),
            model_supports_tools,
            model_supports_images,
            request_id,
            0, // no assistant row id in stateless mode
            cancel_rx,
            req.attachments,
            Some(full_context),
            false, // never persist conversation content
            req.requested_model.clone(),
            req.auto_routed,
        );

        Ok(sse)
    }
}

/// One completed tool execution, ready to be fed back to the model.
struct ToolOutcome {
    call_id: String,
    tool_id: String,
    result_text: String,
}

/// Drive the provider + tool loop, emitting SSE events for every pass.
///
/// This is a self-contained `async_stream` so the loop, its intermediate provider
/// streams, and their cleanup all live on the async task that the HTTP layer
/// drives — no shared mutable state across requests.
#[allow(clippy::too_many_arguments)]
fn run_tool_loop(
    db: SqlitePool,
    config: Arc<Config>,
    tools: Arc<ToolRegistry>,
    local_tools: Arc<crate::chat::local_tool::LocalToolState>,
    user_id: i64,
    conversation_id: i64,
    model: String,
    reasoning_effort: Option<String>,
    provider_name: String,
    provider: crate::providers::ProviderBox,
    model_id: i64,
    model_display: String,
    model_supports_tools: bool,
    model_supports_images: bool,
    request_id: String,
    assistant_msg_id: i64,
    mut cancel_rx: watch::Receiver<bool>,
    turn_attachments: Vec<GenerateAttachment>,
    // When Some: caller-supplied context (stateless — no conversation/message
    // table reads or writes). When None: context read from the DB.
    stateless_context: Option<Vec<ChatMessage>>,
    // Whether to persist the final assistant content (false for stateless).
    persist_assistant: bool,
    // The model the client asked for (`auto` or an explicit name) and whether the
    // server routed it. Used to attribute Auto-mode charges to the real model.
    requested_model: String,
    auto_routed: bool,
) -> impl Stream<Item = Result<Event, std::convert::Infallible>> {
    let chat = ChatService::new(db.clone());
    let turn_attachments = Arc::new(turn_attachments);
    // Local-first (stateless) path has a genuine user-interaction pause protocol;
    // the legacy path does not, so `ask_user` is only offered on the stateless path.
    let is_stateless = stateless_context.is_some();

    // Guard settles the reservation as Cancelled if this stream is dropped before
    // the normal settle runs (i.e. mid-turn client disconnect).
    let settled_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let guard = ReservationGuard {
        db: db.clone(),
        user_id,
        request_id: request_id.clone(),
        flag: settled_flag.clone(),
    };

    async_stream::stream! {
        let _keep_guard_alive = &guard;

        // Content-free request-receipt marker (correlated to the turn by request_id).
        tracing::debug!(
            request_id = %request_id,
            provider = provider_name,
            stateless = is_stateless,
            "request received",
        );

        // Emit the resolved model's FRIENDLY display name early so the UI can show
        // "Auto · using {name}". Never exposes the internal provider id.
        yield Ok(Event::default().event("model").data(
            serde_json::json!({ "display": model_display }).to_string(),
        ));

        // Messages accumulate across tool passes. If the caller supplied context
        // (stateless), use it directly; else read from the persisted history.
        let mut messages: Vec<ChatMessage> = if let Some(ctx) = stateless_context {
            let mut out = vec![ChatMessage::new(ChatRole::System, BASE_SYSTEM_PROMPT)];
            out.extend(ctx);
            out
        } else {
            match chat.list_messages_for_prompt(conversation_id).await {
                Ok(hist) => {
                    let mut out =
                        vec![ChatMessage::new(ChatRole::System, BASE_SYSTEM_PROMPT)];
                    for m in hist {
                        if m.content.trim().is_empty() {
                            continue;
                        }
                        let role = match m.role.as_str() {
                            "user" => ChatRole::User,
                            "assistant" => ChatRole::Assistant,
                            _ => ChatRole::System,
                        };
                        out.push(ChatMessage::new(role, m.content));
                    }
                    out
                }
                Err(_) => vec![ChatMessage::new(ChatRole::System, BASE_SYSTEM_PROMPT)],
            }
        };

        // ------------------------------------------------------------------
        // Fold this turn's in-memory attachments into the latest user message so
        // the model can actually use them (it otherwise only sees the text):
        //   * text-based files  → their extracted content is appended to the text.
        //   * image attachments → forwarded as vision parts when the model accepts
        //     image input.
        // Nothing is persisted; the bytes stay in RAM for this turn only.
        // ------------------------------------------------------------------
        if !turn_attachments.is_empty() {
            let mut text_note = String::new();
            let mut images: Vec<String> = Vec::new();
            let mut folded_chars = 0usize;
            for a in turn_attachments.iter() {
                if let Some(text) = attachment_text(a) {
                    if folded_chars >= MAX_FOLDED_CHARS_TOTAL {
                        // Budget exhausted: name the remaining files so the model
                        // knows they exist and can read them with file_analysis.
                        text_note.push_str(&format!(
                            "\n[Attachment `{}` ({}) is attached but was not inlined — read it with the file_analysis tool.]",
                            a.name, a.mime
                        ));
                        continue;
                    }
                    let budget = MAX_FOLDED_CHARS_PER_FILE
                        .min(MAX_FOLDED_CHARS_TOTAL - folded_chars);
                    let mut body: String = text.chars().take(budget).collect();
                    let truncated = text.chars().count() > budget;
                    if truncated {
                        body.push_str("\n…[truncated — read the rest with the file_analysis tool]");
                    }
                    folded_chars += body.chars().count();
                    if !text_note.is_empty() {
                        text_note.push('\n');
                    }
                    text_note.push_str(&format!(
                        "[Attachment `{}` ({}) content:]\n{}",
                        a.name, a.mime, body
                    ));
                } else if model_supports_images && a.mime.starts_with("image/") && a.mime != "image/svg+xml" {
                    images.push(attachment_data_url(a));
                }
            }
            if let Some(last_user) = messages
                .iter_mut()
                .rev()
                .find(|m| m.role == ChatRole::User)
            {
                if !text_note.is_empty() {
                    if !last_user.content.is_empty() {
                        last_user.content.push_str("\n\n");
                    }
                    last_user.content.push_str(&text_note);
                }
                last_user.images = images;
            }
        }

        // The user-visible answer. It is the text of the LAST pass that produced
        // any, never a concatenation of every pass: a model that writes a plan,
        // runs a tool, then restates the plan would otherwise print the plan twice
        // (the reported duplicate-response bug). Each pass's text is buffered in
        // `pass_accumulated` and adopted as the answer when the pass ends.
        let mut accumulated = String::new();
        let mut pass_accumulated = String::new();
        // Set when a pure-text pass was nudged to continue. The next pass either
        // RESTATES that text (replace it) or CONTINUES it mid-sentence (append).
        // Which one is decided from the superseded text itself: a finished
        // sentence means the model is restating; an unfinished one means it was
        // cut off and is continuing. Getting this wrong either printed the answer
        // twice or truncated it mid-word ("You" + "r demo.html ...").
        let mut supersede_text: Option<String> = None;
        let mut input_tokens: Option<i64> = None;
        let mut output_tokens: Option<i64> = None;
        // Provider-reported reasoning (thinking) tokens for the LAST pass that
        // reported them. Surfaced on the terminal `done` event so the UI/dev stats
        // can show whether High effort actually produced reasoning, without ever
        // exposing the reasoning CONTENT.
        let mut reasoning_tokens: Option<i64> = None;
        // Whether the model produced ANY visible reasoning this turn. A turn that
        // reasoned for a long time and then hit the output cap (or was cut off)
        // must not be reported as "finished without generating a response" — that
        // reads as a bug to the user. It is a distinct, recoverable terminal.
        let mut saw_thinking = false;
        // Why the provider ended the LAST pass (stop / length / incomplete). Used to
        // mark an output-limit-truncated response so the UI can offer Continue.
        let mut finish_reason: Option<crate::providers::traits::FinishReason> = None;
        let mut conned = false;
        let mut stage_failed = false;
        // Effort-scaled limits: a high/ULTRA effort agent is expected to run a long,
        // self-directed tool loop (call tools, think, call more tools) until IT is
        // satisfied, so it gets a very generous budget. Default/medium/LOW keep the
        // historic bounded behavior. These are high but NOT truly unbounded, so a
        // pathological model that loops forever still terminates and the concluding
        // pass produces a user-facing answer. Sizing is driven by the requested effort.
        let (tool_limit, subagent_limit) = match reasoning_effort.as_deref() {
            Some("high") | Some("ultra") => (MAX_TOOL_CALLS_HIGH, MAX_SUBAGENT_CALLS_PER_TURN_HIGH),
            Some("medium") => (MAX_TOOL_CALLS_MEDIUM, MAX_SUBAGENT_CALLS_PER_TURN_MEDIUM),
            _ => (MAX_TOOL_CALLS, MAX_SUBAGENT_CALLS_PER_TURN),
        };
        let mut budget = TurnBudget::new(tool_limit);
        let mut budget_exhausted = false;
        // Set when the model asked the user a genuine question: the generation is
        // PAUSED (status "paused"), the question is surfaced to the user, and the
        // assistant waits for an answer instead of guessing or continuing.
        let mut paused_for_user = false;
        // Set when this turn actually ran any non-pause tool work (delegates, local
        // data tools, or a general tool call) and produced user-visible output. Used
        // to distinguish a genuinely empty completion from a tool-only flow where the
        // final pass happened to write no text.
        let mut produced_work = false;
        let mut failed_work = false;
        // Tools that failed NON-RETRYABLY this turn (quota exhausted, missing key,
        // permission denied). A repeat call is answered from this record instead of
        // re-running, so the user never sees the same failure twice and the model
        // cannot burn passes on a doomed call.
        let mut non_retryable_failures: std::collections::HashMap<String, String> =
            std::collections::HashMap::new();
        // Turn-scoped flags: a capability group was just activated, or a task-plan
        // execution was just DECLARED (begin_task_execution) — but neither actually
        // performed the work. When the very next pass is announce-only prose, treat
        // it as transitional (NOT a final answer) even if it is long, so the model is
        // pushed to run the unlocked tool / execute the tasks it promised. Both are
        // bounded by the normal completion-prompt cap, so continuation stays finite.
        let mut activated_capability_this_turn = false;
        let mut declared_execution_this_turn = false;
        // Content-free provider/tool-loop pass counter for debug timing.
        let mut pass_no = 0usize;
        // Agentic completion: when a tool-working turn hits a pass with NO tool
        // calls, the model may have either finished or paused mid-task. We give it a
        // bounded number of explicit "finish or continue" nudges so it keeps working
        // until it genuinely completes (like Claude Code / Codex), without looping
        // forever. A substantive final answer ends the turn immediately.
        let mut completion_prompts = 0usize;
        const MAX_COMPLETION_PROMPTS: usize = 3;
        const SUBSTANTIVE_ANSWER_MIN: usize = 120;
        // Bounds the total number of EXTRA ULTRA passes (verification + final
        // self-review) so the multi-stage pipeline stays finite, never unbounded.
        let mut ultra_extra_passes = 0usize;
        // Content-free latency instrumentation: total tool calls executed this turn
        // and provider time-to-first-delta in milliseconds (last pass). Correlated
        // with `request_id` in the turn-end log; never logs contents/credentials.
        let mut total_tool_calls = 0usize;
        // Separate, bounded counter for subagent delegations (does not consume the
        // regular tool budget, so it cannot starve follow-up tools).
        let mut subagent_calls_turn = 0usize;
        let mut last_pass_ttf_ms: Option<u64> = None;
        // Content-free instrumentation of the last provider pass: number of tools
        // offered and the approximate serialized tool-schema bytes → estimated
        // tokens (≈3.5 chars/token) without ever logging schema contents.
        let mut last_pass_tool_count = 0usize;
        let mut last_pass_tools_bytes = 0usize;
        let mut tool_ctx = ToolContext::new(db.clone(), config.clone(), user_id, conversation_id);
        tool_ctx.turn_attachments = turn_attachments.clone();
        // Phase 4C: give the `delegate_to_agent` tool a bounded, isolated
        // subagent runner bound to this turn's provider/model/cancellation.
        tool_ctx.subagents = Some(Arc::new(crate::subagent::SubagentRunner {
            provider: provider.clone(),
            model: model.clone(),
            model_id,
            tools: tools.clone(),
            db: db.clone(),
            config: config.clone(),
            user_id,
            request_id: request_id.clone(),
            cancel_rx: cancel_rx.clone(),
            concurrency: Arc::new(tokio::sync::Semaphore::new(
                crate::subagent::MAX_CONCURRENT_SUBAGENTS,
            )),
            failures: std::sync::Mutex::new(std::collections::HashMap::new()),
        }));

        // Provider-independent usage accounting for this turn. One recorder owns
        // the turn's identity + rate snapshot; every inference pass (primary,
        // tool follow-up, retry, ULTRA stage, concluding, subagent) records into
        // it. Content-free: token counts and model identity only.
        let mut usage_recorder = crate::usage::accounting::UsageRecorder::new(
            db.clone(),
            user_id,
            request_id.clone(),
            Some(model_id),
            provider_name.clone(),
            model.clone(),
            requested_model.clone(),
            auto_routed,
        )
        .await;
        // Running total of weighted micro-credits charged this turn.
        let mut turn_micro_credits: i64 = 0;
        // Prompt size of the CURRENT pass, in characters, for the labeled estimate
        // used when a provider reports no usage. Recomputed per pass.
        let mut pass_prompt_chars: u64 = 0;
        // Output size of the CURRENT pass, in characters, for the same estimate.
        let mut pass_output_chars: u64 = 0;

        // Build the tool schema list once, only when the model supports tools and
        // the user can use them. This is the authoritative capability gate.
        let has_turn_image = turn_attachments
            .iter()
            .any(|a| a.mime.starts_with("image/"));
        // DB + permission-gated set of tools this user may see/run this turn.
        let permitted: Vec<(String, serde_json::Value)> = if model_supports_tools {
            crate::tools::executor::permitted_schemas(&tools, &tool_ctx)
                .await
                .into_iter()
                // `ask_user` needs a real pause-and-resume (only the stateless/local-first
                // path has one). Exclude it on the legacy path (no pause mechanism).
                .filter(|(id, _)| !(id == "ask_user" && !is_stateless))
                // Tools whose data lives in the browser (personal memory, conversation
                // search, historical message retrieval) are executed client-side on
                // the stateless path via the local-data tool bridge
                // (`client_tool_request` / `POST /api/chat/tool-result`); on the
                // legacy path they run against server-side tables. Either way they
                // are offered to the model.
                // These tools operate on the CURRENT turn's attached image; if
                // none is attached, offering them makes the model call them, fail,
                // and spin. Only expose when an image is actually in this turn
                // (attachments are ephemeral — the user must re-attach).
                .filter(|(id, _)| {
                    !((id == "image_edit"
                        || id == "generate_image_variation"
                        || id == "inspect_image")
                        && !has_turn_image)
                })
                .collect()
        } else {
            Vec::new()
        };
        // Name -> schema for every permitted tool (authoritative DB/permission gate).
        let permitted_map: std::collections::HashMap<&str, &serde_json::Value> =
            permitted.iter().map(|(id, s)| (id.as_str(), s)).collect();

        // Lazy capability activation: on the first pass the model sees only the
        // small default core + the activate_capabilities tool. Requesting a group
        // activates its (still permitted) schemas for the rest of the turn.
        let mut active_tools: Vec<&str> = crate::capabilities::CORE_TOOLS
            .iter()
            .copied()
            .filter(|id| permitted_map.contains_key(id))
            .collect();
        active_tools.sort_unstable();
        let mut activations_used = 0usize;
        // Hard-stop guard so a pathological model that ONLY requests capability
        // groups (never runs a real tool) cannot loop forever: once the activation
        // budget is exhausted, the turn terminates.
        let mut activation_hard_stop = false;

        // Build the per-pass tool list (active groups + the activation tool).
        // `permitted_map` is DB-gated, so activation can never expose a tool the
        // user is not permitted to use (or one that is disabled).
        let build_model_tools = |active: &[&str]| -> Vec<ToolSpec> {
            let mut specs: Vec<ToolSpec> = Vec::new();
            for id in active {
                if let Some(params) = permitted_map.get(id) {
                    specs.push(ToolSpec {
                        name: id.to_string(),
                        description: tools
                            .get(id)
                            .map(|t| t.description.to_string())
                            .unwrap_or_default(),
                        parameters: (*params).clone(),
                    });
                }
            }
            specs.push(crate::capabilities::activate_tool_spec());
            specs
        };

        // ------------------------------------------------------------------
        // The tool loop
        // ------------------------------------------------------------------
        // Effort-mode approach guidance: pushed ONCE as a System message so the model
        // knows HOW to approach this turn (low = fast/minimal, medium = balanced,
        // high = thorough/plan, ultra = multi-stage). Simple questions still get
        // direct answers per the phrasing; this changes strategy, not forced tooling.
        let mode_frame = effort_mode_instruction(reasoning_effort.as_deref());
        if !mode_frame.is_empty() {
            // Insert at the FRONT (as leading system guidance) so the user's current
            // message stays the LAST message — the mock provider's tool-decision and
            // many downstream consumers rely on `messages.last()` being the user turn.
            messages.insert(0, ChatMessage::new(ChatRole::System, mode_frame));
        }
        loop {
            // Cancellation propagates to every provider pass.
            if *cancel_rx.borrow() {
                conned = true;
                break;
            }
            // Activation-budget exhaustion: a model that only requests capability
            // groups (never real work) must not loop indefinitely.
            if activation_hard_stop {
                break;
            }

            // Content-free stage diagnostics to spot latency without logging
            // prompts/responses. Gated by tracing::debug (off in prod).
            pass_no += 1;
            let pass_start = std::time::Instant::now();
            let mut pass_first_delta: Option<std::time::Instant> = None;
            // Prompt size for the labeled estimate fallback (characters only).
            pass_prompt_chars = messages
                .iter()
                .map(|m| m.content.chars().count() as u64)
                .sum();
            pass_output_chars = 0;
            // Provider-reported usage for THIS pass (normalized), if any.
            let mut pass_reported: Option<crate::usage::accounting::TokenUsage> = None;

            let provider_req = ChatRequest {
                model: model.clone(),
                messages: messages.clone(),
                max_output_tokens: None,
                think_more: matches!(reasoning_effort.as_deref(), Some("high" | "ultra")),
                reasoning_effort: reasoning_effort.clone(),
                // Rebuild each pass: newly-activated groups are included immediately.
                tools: {
                    let model_tools = build_model_tools(&active_tools);
                    // Content-free instrumentation memory: record the serialized
                    // tool-schema size/count of this pass for the turn-end log.
                    last_pass_tool_count = model_tools.len();
                    last_pass_tools_bytes = model_tools
                        .iter()
                        .map(|t| t.name.len() + t.description.len() + t.parameters.to_string().len())
                        .sum::<usize>();
                    if model_tools.is_empty() {
                        None
                    } else {
                        Some(model_tools)
                    }
                },
            };

            let provider_stream = match provider.stream(provider_req, cancel_rx.clone()).await {
                Ok(s) => s,
                Err(e) => {
                    tracing::warn!(error = %e, provider = provider_name, "provider failed before streaming");
                    // The reservation was never consumed by an upstream that
                    // accepted the request → refund.
                    settled_flag.store(true, std::sync::atomic::Ordering::SeqCst);
                    let _ = usage::settle_generation(&db, user_id, &request_id, Outcome::Failed).await;
                    let _ = usage::record_usage(
                        &db, user_id, Some(model_id), Some(&provider_name),
                        "failed", None, None, Some(&request_id),
                    ).await;
                    // Emit a terminal error event then stop.
                    yield Ok(Event::default().event("error").data("{\"status\":\"provider_error\"}"));
                    return;
                }
            };

            futures::pin_mut!(provider_stream);
            let mut provider_failed = false;
            let mut calls_this_pass: Vec<ProviderToolCall> = Vec::new();
            let mut done_tokens: Option<(Option<i64>, Option<i64>)> = None;
            pass_accumulated.clear();

            while let Some(ev) = provider_stream.next().await {
                match ev {
                    Ok(StreamEvent::Thinking(text)) => {
                        // Thinking is streamed live to the client but is NOT part
                        // of the persisted answer content, nor of the assistant
                        // tool-call content fed back to the model.
                        // Only NON-EMPTY reasoning counts as "the model thought":
                        // an empty thinking frame must not turn an empty turn into
                        // a "thinking_only" terminal.
                        if !text.trim().is_empty() {
                            saw_thinking = true;
                        }
                        yield Ok(Event::default().event("thinking").data(text));
                    }
                    Ok(StreamEvent::Delta(text)) => {
                        if pass_first_delta.is_none() {
                            pass_first_delta = Some(std::time::Instant::now());
                        }
                        // The answer is the LAST pass that wrote text, so when a
                        // new pass starts writing after a previous one already did,
                        // tell the client to REPLACE what it has. Without this the
                        // client would append pass 2 to pass 1 and the user would
                        // see the same plan/answer printed twice.
                        if pass_accumulated.is_empty() {
                            if let Some(prev) = supersede_text.take() {
                                if ends_sentence(&prev) {
                                    // The model finished a thought and is now
                                    // restating it: replace, never append.
                                    yield Ok(Event::default().event("answer_reset").data("{}"));
                                } else {
                                    // Cut off mid-sentence: this pass continues it,
                                    // so keep what the user already saw.
                                    pass_accumulated = prev;
                                }
                            }
                        }
                        // Buffer this pass's text. It becomes the answer when the
                        // pass ends (see the reconciliation below), so a later pass
                        // REPLACES the answer instead of appending to it.
                        pass_accumulated.push_str(&text);
                        pass_output_chars += text.chars().count() as u64;
                        yield Ok(Event::default().event("delta").data(text));
                    }
                    Ok(StreamEvent::ToolCall(call)) => {
                        calls_this_pass.push(call);
                    }
                    Ok(StreamEvent::Done { input_tokens: it, output_tokens: ot, reasoning_tokens: rt, cached_input_tokens: ct, finish_reason: fr }) => {
                        done_tokens = Some((it.map(|v| v as i64), ot.map(|v| v as i64)));
                        if let Some(r) = rt {
                            reasoning_tokens = Some(r as i64);
                        }
                        // Normalize this pass's provider-reported usage. Cached and
                        // reasoning counts are SUBSETS, so they can never inflate
                        // the charge.
                        pass_reported = crate::usage::accounting::normalize_provider_usage(
                            it, ot, ct, rt,
                        );
                        finish_reason = Some(fr);
                    }
                    Err(e) => {
                        tracing::warn!(error = %e, provider = provider_name, "provider stream error");
                        provider_failed = true;
                        break;
                    }
                }
            }

            // Content-free provider time-to-first-delta for this pass.
            last_pass_ttf_ms = pass_first_delta.map(|t| t.duration_since(pass_start).as_millis() as u64);

            // Record this inference pass in the durable usage ledger. Provider
            // usage when reported, otherwise a clearly labeled estimate. The pass
            // kind distinguishes the primary call from tool follow-ups.
            {
                let kind = if pass_no == 1 {
                    crate::usage::accounting::PassKind::Primary
                } else {
                    crate::usage::accounting::PassKind::ToolFollowUp
                };
                let resolved = crate::usage::accounting::resolve_usage(
                    pass_reported,
                    pass_prompt_chars,
                    pass_output_chars,
                );
                turn_micro_credits += usage_recorder.record(kind, resolved).await;
            }

            if let Some((it, ot)) = done_tokens {
                input_tokens = it;
                output_tokens = ot;
            }

            // (Removed) model-generated "what am I doing" live-title:
            // it made a synchronous non-streaming provider round-trip on the
            // critical path after every pass (could block tool dispatch and the
            // next inference pass). The frontend already derives a deterministic
            // live-action label from the streamed reasoning text
            // (`summarizeThinking`), so no provider call is needed.

            // If the provider errored mid-stream, treat the turn as failed.
            if provider_failed {
                settled_flag.store(true, std::sync::atomic::Ordering::SeqCst);
                let _ = chat
                    .update_message_content(user_id, conversation_id, assistant_msg_id, &accumulated, input_tokens, output_tokens)
                    .await;
                let _ = usage::settle_generation(&db, user_id, &request_id, Outcome::Failed).await;
                let _ = usage::record_usage(
                    &db, user_id, Some(model_id), Some(&provider_name),
                    "failed", input_tokens, output_tokens, Some(&request_id),
                ).await;
                yield Ok(Event::default().event("error").data("{\"status\":\"provider_error\"}"));
                return;
            }

            // If cancelled mid-pass, stop (do not run tools).
            if *cancel_rx.borrow() {
                conned = true;
                break;
            }

            // Adopt this pass's text as the answer when it produced any. The answer
            // is therefore the LAST pass that wrote text, never a concatenation of
            // every pass (which printed a plan twice when the model restated it).
            // An empty pass (e.g. tool-only) leaves the previous answer intact.
            if !pass_accumulated.trim().is_empty() {
                accumulated = pass_accumulated.clone();
            }
            // A pass that ran tools did real work: its narration is progress, not a
            // restatement, so a later pass must not supersede it.
            if !calls_this_pass.is_empty() {
                supersede_text = None;
            }

            // Content-free: how long the provider pass took (identifies provider
            // latency vs. tool/bridge latency in slow turns).
            tracing::debug!(
                pass = pass_no,
                ms = pass_start.elapsed().as_millis() as u64,
                tool_calls = calls_this_pass.len(),
                provider = provider_name,
                "provider pass complete"
            );

            // No tool calls this pass.
            if calls_this_pass.is_empty() {
                // Agentic-completion contract (Claude Code / Codex style): if this
                // turn actually ran tools (agentic task) and the just-produced text is
                // a short/transitional line rather than a real final answer, the model
                // likely paused mid-task — nudge it to either produce its complete
                // final answer or continue with the next tool call, and keep looping.
                // Simple conversations (no tool work) and substantive answers end
                // immediately, so ordinary turns aren't slowed down.
                //
                // CRITICAL announce-without-action guard: a no-tool pass after real
                // tool work must NOT be accepted as a final answer when the text is
                // just an unfinished plan/announcement (e.g. "I'll build ... Step 1:
                // generate imagery" then stop). Such text is either SHORT (mid-task)
                // or does NOT end on terminal sentence punctuation (an open plan).
                // Only a text that reads like a COMPLETE answer — ending on
                // . ! ? … — is allowed to finalize immediately. Bounded by
                // MAX_COMPLETION_PROMPTS either way.
                let just_primed = activated_capability_this_turn || declared_execution_this_turn;
                let textual = pass_accumulated.trim();
                // A complete answer may end on terminal punctuation OR on a
                // closing delimiter (a parenthesis, bracket, quote, emphasis mark,
                // or code fence). Treating ")" or "*" as unfinished nudged the model
                // to restate an already-complete answer, which is what produced the
                // duplicated responses the user reported.
                let ended_complete = textual
                    .chars()
                    .rev()
                    .find(|c| !c.is_whitespace())
                    .map(|c| {
                        matches!(
                            c,
                            '.' | '!' | '?' | '\u{2026}' | ')' | ']' | '}' | '"' | '*' | '`' | ':' | ';'
                        )
                    })
                    .unwrap_or(false);
                let short_or_unfinished =
                    textual.chars().count() < SUBSTANTIVE_ANSWER_MIN || !ended_complete;
                let normal_transitional = produced_work
                    && completion_prompts < MAX_COMPLETION_PROMPTS
                    && short_or_unfinished;
                let primed_transitional = just_primed
                    && completion_prompts < MAX_COMPLETION_PROMPTS
                    && !produced_work;
                if normal_transitional || primed_transitional {
                    completion_prompts += 1;
                    let msg = if declared_execution_this_turn {
                        "You DECLARED a task execution but have not actually run it. \
                         Now call the task-execution tools (update_task / complete_task) \
                         to do the work, or report a concrete blocker. A declaration \
                         alone is NOT completion."
                    } else if activated_capability_this_turn {
                        "You just activated a capability group but have not used its \
                         tool. Now call the unlocked tool actually to do the work it \
                         enables. Activation without use is NOT a result."
                    } else {
                        "The task you have been working on may still be incomplete. \
                         If it is done, now produce the user's COMPLETE final answer \
                         (this ends the turn). If more work is required, call the next \
                         tool to continue. Do not merely restate progress or say what \
                         you are going to do next — actually finish the task or make \
                         the needed tool call."
                    };
                    messages.push(ChatMessage::new(ChatRole::System, msg));
                    supersede_text = Some(pass_accumulated.clone());
                    // The turn is NOT finished: it is starting another internal
                    // pass. Tell the client so the UI shows live progress instead
                    // of looking frozen on the last settled row.
                    yield Ok(Event::default().event("activity").data("Continuing the work"));
                    continue;
                }
                // Otherwise the model is finished: persist + settle + done.
                break;
            }

            // The model proposed one or more tool calls. Run them.
            let mut outcomes: Vec<ToolOutcome> = Vec::new();

            // Phase 4C: run independent `delegate_to_agent` calls CONCURRENTLY, streaming
            // live per-subagent status as it happens (queued→running→completed/
            // failed/timed_out). Each delegate emits its own terminal event the
            // moment it finishes, even while others are still active. Results are
            // collected and fed back in the ORIGINAL tool-call order so
            // call/result association stays correct despite out-of-order finishes.
            let mut handled_delegate_ids: Vec<String> = Vec::new();
            {
                let delegates: Vec<&crate::providers::traits::ProviderToolCall> =
                    calls_this_pass.iter().filter(|c| c.name == "delegate_to_agent").collect();
                if !delegates.is_empty() {
                    let (status_tx, mut status_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
                    // Bound the batch by the separate, effort-scaled subagent cap (NOT
                    // the regular tool budget), so delegations never consume the budget
                    // the main agent needs for follow-up tools. Excess delegates beyond
                    // the cap are dropped from this pass (bounded anti-runaway) but
                    // still marked handled so they do not fall through to a second path.
                    let remaining_cap = subagent_limit.saturating_sub(subagent_calls_turn);
                    let runnable_count = delegates.len().min(remaining_cap);
                    for (i, call) in delegates.iter().enumerate() {
                        handled_delegate_ids.push(call.id.clone());
                        if i >= runnable_count {
                            // Above the cap: emit a clear "not run" state for the UI.
                            let json = serde_json::json!({ "id": call.id, "name": call.name, "status": "error", "result": format!("subagent limit reached (max {subagent_limit})") });
                            yield Ok(Event::default().event("tool").data(json.to_string()));
                            continue;
                        }
                        let json = serde_json::json!({ "id": call.id, "name": call.name, "status": "start" });
                        yield Ok(Event::default().event("tool").data(json.to_string()));
                        subagent_calls_turn += 1;
                    }
                    let subagent_runner = tool_ctx.subagents.clone();
                    let mut futs = futures::stream::FuturesUnordered::new();
                    // Only spawn the delegates within the bounded cap; the rest were
                    // intentionally not started.
                    for call in delegates.iter().take(runnable_count) {
                        let runner = subagent_runner.clone();
                        let sub_ctx = tool_ctx.clone();
                        let tx = status_tx.clone();
                        let args = parse_args(&call.arguments);
                        futs.push(async move {
                            let result = match &runner {
                                Some(r) => {
                                    let role_str = args["role"].as_str().unwrap_or("").to_string();
                                    let role = crate::subagent::Role::from_label(&role_str);
                                    let task = args["task"].as_str().unwrap_or("").to_string();
                                    let context = args["context"].as_str().map(str::to_string);
                                    match role {
                                        Some(role) => {
                                            r.run_delegate(&sub_ctx, &call.id, role, &task, context.as_deref(), &tx).await
                                        }
                                        None => serde_json::json!({
                                            "ok": false, "reason": "validation",
                                            "retryable": false,
                                            "message": format!("unknown role '{role_str}'") }),
                                    }
                                }
                                None => serde_json::json!({
                                    "ok": false, "reason": "unavailable",
                                    "retryable": false,
                                    "message": "subagents unavailable" }),
                            };
                            (call.id.clone(), call.name.clone(), result)
                        });
                    }

                    // Drive status events (immediate) and delegate futures together.
                    let mut results: std::collections::HashMap<String, (String, serde_json::Value)> = std::collections::HashMap::new();
                    loop {
                        tokio::select! {
                            biased;
                            maybe_status = status_rx.recv() => {
                                match maybe_status {
                                    Some(raw) => {
                                        // Forward the live per-subagent status as an SSE `tool`
                                        // event immediately (no waiting for the whole batch).
                                        if let Ok(status) = serde_json::from_str::<serde_json::Value>(&raw) {
                                            let call_id = status["call_id"].as_str().unwrap_or("").to_string();
                                            let status_name = status["status"].as_str().unwrap_or("").to_string();
                                            let tool_json = serde_json::json!({
                                                "id": call_id,
                                                "name": "delegate_to_agent",
                                                "status": if status_name == "completed" { "success" }
                                                    else if status_name == "queued" || status_name == "running" { "start" }
                                                    else { "error" },
                                                "subagent": status,
                                            });
                                            yield Ok(Event::default().event("tool").data(tool_json.to_string()));
                                        }
                                    }
                                    None => break,
                                }
                            }
                            maybe_res = futs.next() => {
                                match maybe_res {
                                    Some((call_id, name, result)) => {
                                        results.insert(call_id.clone(), (name, result));
                                    }
                                    None => break,
                                }
                            }
                        }
                    }

                    // Emit final per-call success/error events + outcomes in the
                    // ORIGINAL tool-call order (association + ordering preserved).
                    for call in delegates.iter() {
                        if let Some((name, result)) = results.remove(&call.id) {
                            let ok = result["ok"].as_bool().unwrap_or(false);
                            let result_text = serde_json::to_string(&result).unwrap_or_default();
                            let status = if ok { "success" } else { "error" };
                            // Surface a bounded preview of the subagent's output on
                            // completion so the UI shows the result immediately.
                            let output = result["output"].as_str().unwrap_or("")
                                .chars().take(400).collect::<String>();
                            let subagent = serde_json::json!({
                                "call_id": call.id,
                                "role": result["agent"].as_str().unwrap_or("Subagent"),
                                "status": if ok { "completed" } else { "failed" },
                                "message": result["message"].as_str().map(str::to_string),
                                "retryable": result["retryable"].as_bool(),
                                "output": if ok { serde_json::Value::String(output) } else { serde_json::Value::Null },
                            });
                            let json = serde_json::json!({ "id": call.id, "name": name, "status": status, "result": result_text, "subagent": subagent });
                            yield Ok(Event::default().event("tool").data(json.to_string()));
                            outcomes.push(ToolOutcome { call_id: call.id.clone(), tool_id: name, result_text });
                            if ok {
                                produced_work = true;
                            } else {
                                failed_work = true;
                            }
                            total_tool_calls += 1;
                        }
                    }
                }
            }
            for call in calls_this_pass {
                // `run_tool_call` counts EVERY attempted call against the budget
                // (including ones that fail validation/permission), so a model
                // that keeps proposing failing calls cannot loop unboundedly.
                // Stop mid-pass once the per-turn cap is reached, even if the
                // model dumped many calls in one response.
                if !budget.available() {
                    break;
                }
                // Already handled concurrently above (Phase 4C delegates).
                if handled_delegate_ids.contains(&call.id) {
                    continue;
                }
                // A tool that already failed NON-RETRYABLY this turn (quota
                // exhausted, missing key, permission denied) must not run again.
                // Re-running it cannot succeed, and each attempt produced a
                // duplicate failure row in the UI (the reported "web search
                // monthly credit limit reached" appearing twice). Answer the
                // repeat call from the recorded failure instead.
                if let Some(prior) = non_retryable_failures.get(&call.name) {
                    let tool_json = serde_json::json!({
                        "id": call.id,
                        "name": call.name,
                        "status": "error",
                        "result": prior,
                        "display_result": prior,
                    });
                    yield Ok(Event::default().event("tool").data(tool_json.to_string()));
                    outcomes.push(ToolOutcome {
                        call_id: call.id.clone(),
                        tool_id: call.name.clone(),
                        result_text: prior.clone(),
                    });
                    failed_work = true;
                    continue;
                }
                let tool_start = std::time::Instant::now();

                let tool_json = serde_json::json!({
                    "id": call.id,
                    "name": call.name,
                    "status": "start",
                });
                yield Ok(Event::default().event("tool").data(tool_json.to_string()));

                let result: Result<serde_json::Value, crate::tools::errors::ToolError> =
                    if call.name == crate::capabilities::ACTIVATE_TOOL {
                        // Lazy capability activation: extend the offered tool set
                        // for the rest of the turn. Runs independently of the
                        // normal tool-call budget (`activations_used` replaces it)
                        // and does NOT count as produced work.
                        activations_used += 1;
                        if activations_used > crate::capabilities::MAX_ACTIVATIONS {
                            // Bounded: too many activation requests → fail this call
                            // and request the turn terminate (no infinite loop).
                            activation_hard_stop = true;
                            Err(crate::tools::errors::ToolError::validation(format!(
                                "too many capability activations this turn (max {})",
                                crate::capabilities::MAX_ACTIVATIONS
                            )))
                        } else {
                            match crate::capabilities::activate_groups(&call.arguments, &permitted_map, &mut active_tools) {
                                Ok(activated) => Ok(serde_json::json!({
                                    "activated": activated,
                                    "available_now": &active_tools,
                                })),
                                Err(e) => Err(crate::tools::errors::ToolError::validation(e)),
                            }
                        }
                    } else if call.name == "ask_user" {
                    // Genuine INTERACTION, not a tool-completion: ask the user a
                    // question, then PAUSE the generation (application-level
                    // suspended state). We do NOT block on a live request and we do
                    // NOT fabricate an answer. The frontend stores the pending
                    // question, and when the user answers it issues a NEW inference
                    // with the answer placed exactly once in the existing context.
                    budget.used += 1;
                    let args = parse_args(&call.arguments);
                    let question = args["question"].as_str().unwrap_or_default().to_string();
                    let options: Vec<String> = args["options"]
                        .as_array()
                        .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
                        .unwrap_or_default();
                    let allow_free_text = args["allow_free_text"].as_bool().unwrap_or(true);
                    // A stable, turn-scoped pending id (bounds the answer to this
                    // account + conversation + generation).
                    let call_id = &call.id;
                    let pending_id = format!("{request_id}:ask:{call_id}");
                    let ask = serde_json::json!({
                        "pending_id": pending_id,
                        "question": question,
                        "options": options,
                        "allow_free_text": allow_free_text,
                        "conversation_id": conversation_id,
                    });
                    yield Ok(Event::default().event("ask_user").data(ask.to_string()));
                    paused_for_user = true;
                    // Signal to the caller (this branch) that no continuation
                    // should feed a result back; we pause instead.
                    Err(crate::tools::errors::ToolError::validation("__paused__"))
                } else if LOCAL_DATA_TOOLS.contains(&call.name.as_str()) {
                    // Client-side execution (Part 1 bridge): register a short-lived
                    // pending request, tell the browser, and await its result. Count
                    // against the turn budget (like any tool call) to bound loops.
                    budget.used += 1;
                    let request_id = {
                        let (rid, rx) = local_tools.register(user_id, &request_id);
                        // Emit the client_tool_request event with validated args.
                        let treq = serde_json::json!({
                            "request_id": rid,
                            "tool_id": call.name,
                            "args": parse_args(&call.arguments),
                        });
                        yield Ok(Event::default().event("client_tool_request").data(treq.to_string()));
                        // Await the browser's result (bounded), honouring cancel.
                        let outcome = if *cancel_rx.borrow() {
                            Err("cancelled".to_string())
                        } else {
                            tokio::select! {
                                _ = cancel_rx.changed() => Err("cancelled".to_string()),
                                res = rx => match res {
                                    Ok(Ok(v)) => Ok(v),
                                    Ok(Err(e)) => Err(e),
                                    Err(_) => Err("no response".to_string()),
                                },
                                // Bounded, not 45s: a healthy same-origin IndexedDB
                                // round-trip resolves in well under a second. This
                                // short cap means a dead/mis-fired local tool fails
                                // FAST and the turn still reaches its terminal
                                // `done` promptly, instead of freezing the whole
                                // SSE stream (and the user's generating indicator)
                                // for 45s while waiting.
                                _ = tokio::time::sleep(std::time::Duration::from_secs(LOCAL_TOOL_AWAIT_SECS)) => Err("timed out".to_string()),
                            }
                        };
                        outcome.map(|v| {
                            // Bound the result size so the browser can't feedbackloop.
                            let mut txt = v.to_string();
                            if txt.len() > 64 * 1024 {
                                let cut: String = v.to_string().chars().take(64 * 1024 / 4).collect();
                                txt = cut;
                            }
                            serde_json::from_str::<serde_json::Value>(&txt).unwrap_or(serde_json::Value::Null)
                        })
                        .map_err(|e| crate::tools::errors::ToolError::failure(format!("local tool unavailable ({e})")))
                    };
                    request_id
                } else {
                    run_tool_call(
                        &tools,
                        &tool_ctx,
                        &call.name,
                        &parse_args(&call.arguments),
                        &mut budget,
                    )
                    .await
                };

                // Content-free: time a single tool call (server-side, ask_user, or
                // the local bridge await) to identify slow stages in long turns.
                tracing::debug!(
                    tool = call.name,
                    ms = tool_start.elapsed().as_millis() as u64,
                    pass = pass_no,
                    "tool call finished"
                );

                // If this was an `ask_user` pause, stop the whole tool pass — do
                // not feed a fabricated result back, and break out of the outer
                // generation loop so the finalizer emits a "paused" terminal.
                if paused_for_user {
                    break;
                }

                let ok = result.is_ok();
                // Capture the non-retryable flag BEFORE the error is consumed below.
                let non_retryable_message = match &result {
                    Err(e) if e.code == "unavailable" => Some(e.message.clone()),
                    _ => None,
                };
                // Keep the model-only retry guidance out of the activity UI. The
                // tool result still contains the guidance so the model will not
                // repeat a non-retryable call, while `display_result` remains a
                // concise, user-facing error.
                let result_text = match result {
                    Ok(value) => serde_json::to_string(&value).unwrap_or_default(),
                    Err(e) => {
                        // Non-retryable failure (quota exhausted, missing key,
                        // permission denied — all surface as code "unavailable"):
                        // tell the model EXPLICITLY not to retry, otherwise it
                        // burns passes re-proposing the same doomed call and the
                        // user sees identical duplicated failure boxes.
                        let retry_note = if e.code == "unavailable" {
                            " [NON-RETRYABLE failure — this tool cannot succeed this turn. Do NOT call it again; continue without it or tell the user why the result is unavailable.]"
                        } else {
                            ""
                        };
                        format!("{}{}", e.message, retry_note)
                    }
                };
                let display_result = if ok {
                    None
                } else {
                    result_text
                        .split_once(" [NON-RETRYABLE failure")
                        .map(|(message, _)| message.to_string())
                        .or_else(|| Some(result_text.clone()))
                };
                // Remember a non-retryable failure so a repeat call this turn is
                // answered from the record instead of re-running (no duplicate
                // failure rows, no wasted passes).
                if let Some(message) = non_retryable_message {
                    non_retryable_failures.insert(call.name.clone(), message);
                }
                // Surface generated/edited images to the client as `image` SSE
                // events so the UI can render them (in-memory only; not persisted).
                if ok {
                    if let Ok(v) = serde_json::from_str::<serde_json::Value>(&result_text) {
                        if let Some(images) = v.get("images").and_then(|i| i.as_array()) {
                            for img in images {
                                let url = img.get("url").and_then(serde_json::Value::as_str);
                                let b64 = img.get("b64_json").and_then(serde_json::Value::as_str);
                                if let Some(u) = url {
                                    yield Ok(Event::default().event("image").data(u));
                                } else if let Some(b) = b64 {
                                    yield Ok(Event::default().event("image").data(serde_json::json!({ "b64": b }).to_string()));
                                }
                            }
                        }
                    }
                }
                // Capability activation is plumbing, not a real tool: it does not
                // constitute produced work and is not counted as a tool call.
                // Capture BEFORE `call` is moved into the event/outcome below.
                let is_activation = call.name == crate::capabilities::ACTIVATE_TOOL;
                // `begin_task_execution` is ALSO declarative plumbing: it registers the
                // scope of work but does NOT run any task (the model must then drive
                // update_task/complete_task). It must therefore NOT count as produced
                // work either — otherwise a bare "I'll execute the plan now" + one
                // begin_task_execution call would dodge the no-real-work gate and
                // finalize as success with nothing actually done.
                let is_declarative_task = call.name == "begin_task_execution";
                if is_activation {
                    activated_capability_this_turn = true;
                }
                if is_declarative_task {
                    declared_execution_this_turn = true;
                }
                let tool_json = serde_json::json!({
                    "id": call.id,
                    "name": call.name,
                    "status": if ok { "success" } else { "error" },
                    "result": result_text,
                    "display_result": display_result,
                    // The proposed arguments, so the UI can name the work in plain
                    // language ("Searching the web for …", "Reading index.html").
                    // Bounded: never echo a huge payload back to the client.
                    "args": bounded_args(&call.arguments),
                });
                yield Ok(Event::default().event("tool").data(tool_json.to_string()));
                outcomes.push(ToolOutcome {
                    call_id: call.id,
                    tool_id: call.name,
                    result_text,
                });
                if ok && !is_activation && !is_declarative_task {
                    // A real (non-plumbing) tool executed — this turn did actual work
                    // even if the final pass wrote no text. Declarative calls
                    // (activation / begin_task_execution) do not count; only actual
                    // updates/search/compute/document actions do.
                    produced_work = true;
                    total_tool_calls += 1;
                } else if !ok {
                    failed_work = true;
                }
            }

            // Append the assistant tool-call message and each tool-result message
            // to the message list so the next provider pass can use them.
            messages.push(ChatMessage {
                role: ChatRole::Assistant,
                content: pass_accumulated.clone(),
                tool_calls: Some(
                    outcomes
                        .iter()
                        .map(|o| ProviderToolCall {
                            id: o.call_id.clone(),
                            name: o.tool_id.clone(),
                            arguments: String::new(),
                        })
                        .collect(),
                ),
                tool_call_id: None,
                name: None,
                images: Vec::new(),
            });
            for o in &outcomes {
                messages.push(ChatMessage {
                    role: ChatRole::Tool,
                    content: o.result_text.clone(),
                    tool_calls: None,
                    tool_call_id: Some(o.call_id.clone()),
                    name: Some(o.tool_id.clone()),
                    images: Vec::new(),
                });
            }

            // Enforce the per-turn budget: stop looping once exhausted.
            if paused_for_user {
                // We asked the user a question; stop the generation loop (do not
                // run further tool passes or the concluding/ULTRA passes).
                break;
            }
            if !budget.available() {
                budget_exhausted = true;
                break;
            }
        }

        // ------------------------------------------------------------------
        // Graceful concluding pass when the tool budget is exhausted.
        //
        // A model often streams an intro ("I'll research X...") BEFORE proposing
        // tool calls, then burns the whole budget on calls that fail or return
        // nothing. If we stop there, the user is left with just the intro and an
        // abrupt end. So whenever the budget runs out (and the user hasn't
        // already cancelled), do ONE final provider pass with tools disabled,
        // telling the model to answer directly from what it has.
        // ------------------------------------------------------------------
        if budget_exhausted && !*cancel_rx.borrow() {
            // Skip a needless extra pass if the model already produced a real
            // answer (budget ran out but the request is satisfied) — avoids an
            // unnecessary provider round-trip on every tool-heavy turn. Only run
            // the concluding pass when the accumulated output is empty or just a
            // short intro (the "I'll research X… then stalled" case it fixes).
            if accumulated.trim().chars().count() < CONCLUDING_PASS_MIN_CHARS {
            messages.push(ChatMessage::new(
                ChatRole::System,
                "You have run out of tool calls for this turn and cannot call any \
                 more tools. Answer the user's question directly using only the \
                 information you already have. Do not call tools.",
            ));
            let provider_req = ChatRequest {
                model: model.clone(),
                messages: messages.clone(),
                max_output_tokens: None,
                think_more: matches!(reasoning_effort.as_deref(), Some("high" | "ultra")),
                reasoning_effort: reasoning_effort.clone(),
                tools: None, // tools disabled for this closing pass
            };
            if let Ok(stream) = provider.stream(provider_req, cancel_rx.clone()).await {
                futures::pin_mut!(stream);
                let mut concluding_reported: Option<crate::usage::accounting::TokenUsage> = None;
                let mut concluding_out_chars: u64 = 0;
                while let Some(ev) = stream.next().await {
                    // Respect the Stop button / client disconnect promptly.
                    if *cancel_rx.borrow() {
                        conned = true;
                        break;
                    }
                    match ev {
                        Ok(StreamEvent::Thinking(t)) => {
                            yield Ok(Event::default().event("thinking").data(t));
                        }
                        Ok(StreamEvent::Delta(t)) => {
                            accumulated.push_str(&t);
                            concluding_out_chars += t.chars().count() as u64;
                            yield Ok(Event::default().event("delta").data(t));
                        }
                        Ok(StreamEvent::Done { input_tokens: it, output_tokens: ot, reasoning_tokens: rt, cached_input_tokens: ct, finish_reason: fr }) => {
                            input_tokens = it.map(|v| v as i64);
                            output_tokens = ot.map(|v| v as i64);
                            if let Some(r) = rt {
                                reasoning_tokens = Some(r as i64);
                            }
                            concluding_reported =
                                crate::usage::accounting::normalize_provider_usage(it, ot, ct, rt);
                            finish_reason = Some(fr);
                        }
                        Err(_) => stage_failed = true,
                        Ok(StreamEvent::ToolCall(_)) => {}
                    }
                }
                // Bill the concluding pass like any other inference.
                let prompt_chars = messages
                    .iter()
                    .map(|m| m.content.chars().count() as u64)
                    .sum();
                let resolved = crate::usage::accounting::resolve_usage(
                    concluding_reported,
                    prompt_chars,
                    concluding_out_chars,
                );
                turn_micro_credits += usage_recorder
                    .record(crate::usage::accounting::PassKind::Concluding, resolved)
                    .await;
            }
            } // end: only run concluding pass when output is short
        }

        // ------------------------------------------------------------------
        // ULTRA: VERIFICATION stage (genuinely multi-stage, not just higher
        // reasoning). The answer produced by the tool loop is already the last
        // assistant turn, so verification INSPECTS it instead of being asked to
        // reprint it. It may run tools to re-check a number/fact; whatever it
        // concludes is folded into ONE final answer rather than appended to the
        // user-visible text (appending printed the whole answer again on every
        // pass — the duplicate-response bug).
        // ------------------------------------------------------------------
        if matches!(reasoning_effort.as_deref(), Some("ultra"))
            && !*cancel_rx.borrow()
            && !accumulated.trim().is_empty()
            && ultra_extra_passes < ULTRA_MAX_PASSES
        {
            ultra_extra_passes += 1;
            // Surface the stage in the live activity timeline (a static label, not
            // a provider round-trip) so ULTRA's extra work is visible without
            // printing the answer again.
            yield Ok(Event::default().event("activity").data("Verifying the answer"));
            // Give the verifier the answer it must inspect; the verification prompt
            // alone does not make the prior answer part of the provider context.
            messages.push(ChatMessage::new(ChatRole::Assistant, accumulated.clone()));
            messages.push(ChatMessage::new(ChatRole::System, ULTRA_VERIFY_PROMPT));
            let mut verify_tool_passes = 0usize;
            loop {
                let provider_req = ChatRequest {
                    model: model.clone(),
                    messages: messages.clone(),
                    max_output_tokens: None,
                    think_more: true,
                    reasoning_effort: Some("high".to_string()),
                    // Verification may call tools, so re-offer the current tool set.
                    tools: Some(
                        build_model_tools(&active_tools)
                            .into_iter()
                            .filter(|tool| tool.name != "delegate_to_agent")
                            .collect(),
                    ),
                };
                let mut stage_text = String::new();
                let mut stage_calls: Vec<ProviderToolCall> = Vec::new();
                let mut stage_reported: Option<crate::usage::accounting::TokenUsage> = None;
                if let Ok(stream) = provider.stream(provider_req, cancel_rx.clone()).await {
                    futures::pin_mut!(stream);
                    while let Some(ev) = stream.next().await {
                        if *cancel_rx.borrow() {
                            conned = true;
                            break;
                        }
                        match ev {
                            // Stage text is BUFFERED, never streamed: it is a
                            // candidate replacement, not an addition to the answer.
                            Ok(StreamEvent::Delta(text)) => stage_text.push_str(&text),
                            Ok(StreamEvent::Thinking(t)) => {
                                yield Ok(Event::default().event("thinking").data(t));
                            }
                            Ok(StreamEvent::ToolCall(call)) => stage_calls.push(call),
                            Ok(StreamEvent::Done { input_tokens: it, output_tokens: ot, reasoning_tokens: rt, cached_input_tokens: ct, finish_reason: fr }) => {
                                input_tokens = it.map(|v| v as i64);
                                output_tokens = ot.map(|v| v as i64);
                                if let Some(r) = rt {
                                    reasoning_tokens = Some(r as i64);
                                }
                                stage_reported =
                                    crate::usage::accounting::normalize_provider_usage(it, ot, ct, rt);
                                finish_reason = Some(fr);
                            }
                            Err(_) => stage_failed = true,
                        }
                    }
                }
                // Bill the verification pass (it is a real provider inference).
                {
                    let prompt_chars = messages
                        .iter()
                        .map(|m| m.content.chars().count() as u64)
                        .sum();
                    let resolved = crate::usage::accounting::resolve_usage(
                        stage_reported,
                        prompt_chars,
                        stage_text.chars().count() as u64,
                    );
                    turn_micro_credits += usage_recorder
                        .record(crate::usage::accounting::PassKind::UltraVerify, resolved)
                        .await;
                }
                if conned {
                    break;
                }
                if stage_failed {
                    break;
                }
                // Run the verification tools it asked for (bounded), then let it
                // conclude. Results are fed back so the check is a real one.
                if !stage_calls.is_empty() && verify_tool_passes < ULTRA_VERIFY_TOOL_PASSES {
                    verify_tool_passes += 1;
                    messages.push(ChatMessage {
                        role: ChatRole::Assistant,
                        content: stage_text,
                        tool_calls: Some(stage_calls.clone()),
                        tool_call_id: None,
                        name: None,
                        images: Vec::new(),
                    });
                    for call in &stage_calls {
                        let result = if LOCAL_DATA_TOOLS.contains(&call.name.as_str()) {
                            budget.used += 1;
                            let (rid, rx) = local_tools.register(user_id, &request_id);
                            yield Ok(Event::default().event("client_tool_request").data(
                                serde_json::json!({
                                    "request_id": rid,
                                    "tool_id": call.name,
                                    "args": parse_args(&call.arguments),
                                }).to_string()
                            ));
                            let outcome = if *cancel_rx.borrow() {
                                Err("cancelled".to_string())
                            } else {
                                tokio::select! {
                                    _ = cancel_rx.changed() => Err("cancelled".to_string()),
                                    res = rx => match res {
                                        Ok(Ok(v)) => Ok(v),
                                        Ok(Err(e)) => Err(e),
                                        Err(_) => Err("no response".to_string()),
                                    },
                                    _ = tokio::time::sleep(std::time::Duration::from_secs(LOCAL_TOOL_AWAIT_SECS)) => Err("timed out".to_string()),
                                }
                            };
                            outcome
                                .map(|v| {
                                    let txt = v.to_string();
                                    serde_json::from_str::<serde_json::Value>(&txt).unwrap_or(serde_json::Value::Null)
                                })
                                .map_err(|e| crate::tools::errors::ToolError::failure(format!("local tool unavailable ({e})")))
                        } else {
                            run_tool_call(
                                &tools,
                                &tool_ctx,
                                &call.name,
                                &parse_args(&call.arguments),
                                &mut budget,
                            )
                            .await
                        };
                        let ok = result.is_ok();
                        let result_text = match result {
                            Ok(v) => serde_json::to_string(&v).unwrap_or_default(),
                            Err(e) => e.message,
                        };
                        total_tool_calls += 1;
                        let tool_json = serde_json::json!({
                            "id": call.id,
                            "name": call.name,
                            "status": if ok { "success" } else { "error" },
                            "result": result_text,
                        });
                        yield Ok(Event::default().event("tool").data(tool_json.to_string()));
                        messages.push(ChatMessage {
                            role: ChatRole::Tool,
                            content: result_text,
                            tool_calls: None,
                            tool_call_id: Some(call.id.clone()),
                            name: Some(call.name.clone()),
                            images: Vec::new(),
                        });
                    }
                    continue;
                }
                // No (more) tools: adopt a plausible restatement as the answer.
                if ultra_replacement_is_plausible(&accumulated, &stage_text) {
                    accumulated = stage_text;
                }
                break;
            }
        }

        // ------------------------------------------------------------------
        // ULTRA: self-check / refine loop. Reviews the answer and folds any
        // improvement into the SAME final answer — it never appends a second
        // copy. Bounded by `ultra_extra_passes` (shared with the verification
        // stage) so the whole multi-stage pipeline can't run forever.
        // ------------------------------------------------------------------
        if matches!(reasoning_effort.as_deref(), Some("ultra"))
            && !*cancel_rx.borrow()
            && !accumulated.trim().is_empty()
        {
            for _pass in 0..ULTRA_MAX_PASSES.saturating_sub(ultra_extra_passes) {
                if *cancel_rx.borrow() {
                    break;
                }
                messages.push(ChatMessage::new(ChatRole::System, ULTRA_REVIEW_PROMPT));
                yield Ok(Event::default().event("activity").data("Reviewing the answer"));
                let provider_req = ChatRequest {
                    model: model.clone(),
                    messages: messages.clone(),
                    max_output_tokens: None,
                    think_more: true,
                    reasoning_effort: Some("high".to_string()),
                    tools: None, // no tools during refinement
                };
                let mut stage_text = String::new();
                let mut stage_reported: Option<crate::usage::accounting::TokenUsage> = None;
                if let Ok(stream) = provider.stream(provider_req, cancel_rx.clone()).await {
                    futures::pin_mut!(stream);
                    while let Some(ev) = stream.next().await {
                        if *cancel_rx.borrow() {
                            conned = true;
                            break;
                        }
                        match ev {
                            // Buffered, not streamed — a replacement, not an append.
                            Ok(StreamEvent::Delta(text)) => stage_text.push_str(&text),
                            Ok(StreamEvent::Thinking(t)) => {
                                yield Ok(Event::default().event("thinking").data(t));
                            }
                            Ok(StreamEvent::Done { input_tokens: it, output_tokens: ot, reasoning_tokens: rt, cached_input_tokens: ct, finish_reason: fr }) => {
                                input_tokens = it.map(|v| v as i64);
                                output_tokens = ot.map(|v| v as i64);
                                if let Some(r) = rt {
                                    reasoning_tokens = Some(r as i64);
                                }
                                stage_reported =
                                    crate::usage::accounting::normalize_provider_usage(it, ot, ct, rt);
                                finish_reason = Some(fr);
                            }
                            Err(_) => stage_failed = true,
                            _ => {}
                        }
                    }
                }
                // Bill the review pass (a real provider inference).
                {
                    let prompt_chars = messages
                        .iter()
                        .map(|m| m.content.chars().count() as u64)
                        .sum();
                    let resolved = crate::usage::accounting::resolve_usage(
                        stage_reported,
                        prompt_chars,
                        stage_text.chars().count() as u64,
                    );
                    turn_micro_credits += usage_recorder
                        .record(crate::usage::accounting::PassKind::UltraReview, resolved)
                        .await;
                }
                if conned {
                    break;
                }
                if stage_failed {
                    break;
                }
                // Fold the improvement in. Stop as soon as a pass yields nothing
                // new (the answer is already final) so review never burns the whole
                // budget re-deriving an unchanged answer.
                let improved = ultra_replacement_is_plausible(&accumulated, &stage_text)
                    && stage_text.trim() != accumulated.trim();
                if improved {
                    accumulated = stage_text;
                } else {
                    break;
                }
            }
        }

        // ------------------------------------------------------------------
        // Finalize: persist, settle, emit done.
        // ------------------------------------------------------------------
        let cancelled = *cancel_rx.borrow() || conned;
        // A paused-for-user generation is a distinct terminal: "paused" (waiting
        // for an answer), not success, not cancelled, not failed.
        let status = if paused_for_user {
            "paused"
        } else if cancelled {
            "cancelled"
        } else if stage_failed || (failed_work && accumulated.trim().is_empty()) {
            "error"
        } else if accumulated.trim().is_empty() && !produced_work {
            // A turn that finished normally but produced no user-facing text AND no
            // tool work is NOT a successful completion: emitting "success" with empty
            // content would render as a blank bubble. Surface a distinct recoverable
            // terminal so the frontend can show a useful error. Tool-only flows that
            // ran real work (plan/image/task), and ask_user pauses, are NOT flagged.
            //
            // A turn that DID reason (visible thinking) but produced no answer is a
            // different case: the model thought and then stopped/was cut off. That is
            // "thinking_only", not "empty" — the UI offers Continue instead of
            // claiming the assistant "finished without generating a response".
            if saw_thinking {
                "thinking_only"
            } else {
                "empty"
            }
        } else {
            "success"
        };

        // Persist the assistant content only in the legacy (server-backed) mode;
        // stateless inference never writes conversation content to SQLite.
        if persist_assistant {
            let _ = chat
                .update_message_content(user_id, conversation_id, assistant_msg_id, &accumulated, input_tokens, output_tokens)
                .await;
        }

        settled_flag.store(true, std::sync::atomic::Ordering::SeqCst);
        let outcome = match status {
            "cancelled" => Outcome::Cancelled,
            "error" => Outcome::Failed,
            // A paused generation releases the slot and is tracked distinctly
            // (not counted as a normal completion or a user cancel).
            "paused" => Outcome::Paused,
            _ => Outcome::Completed,
        };
        let _ = usage::settle_generation(&db, user_id, &request_id, outcome).await;
        let _ = usage::record_usage(
            &db, user_id, Some(model_id), Some(&provider_name),
            status, input_tokens, output_tokens, Some(&request_id),
        ).await;

        // Content-free turn-end summary (dev/prod debug diagnostics; never logs
        // prompts, responses, tool results, credentials, or schema contents).
        // Correlated to the frontend trace by `request_id`/message id.
        tracing::debug!(
            request_id = %request_id,
            provider = provider_name,
            status,
            passes = pass_no,
            tool_calls = total_tool_calls,
            tools_offered = last_pass_tool_count,
            tools_bytes = last_pass_tools_bytes,
            tools_est_tokens = (last_pass_tools_bytes as f64 / 3.5).round() as u64,
            message_bytes = {
                // Approximate payload bytes of the message list at the final pass.
                let mut b = 0usize;
                for m in &messages {
                    b += m.role.as_str().len() + m.content.len();
                }
                b
            },
            activated_tools = active_tools.len(),
            activations = activations_used,
            ttf_ms = last_pass_ttf_ms,
            output_len = accumulated.chars().count() as u64,
            provider_input_tokens = input_tokens, // actual provider usage when reported
            provider_reasoning_tokens = reasoning_tokens,
            // Model-weighted accounting for this turn (content-free).
            usage_passes = usage_recorder.passes_recorded(),
            usage_micro_credits = turn_micro_credits,
            usage_rate_version = usage_recorder.rate().rate_version,
            auto_routed = auto_routed,
            finish_reason = match finish_reason {
                Some(crate::providers::traits::FinishReason::Length) => "length",
                Some(crate::providers::traits::FinishReason::Incomplete) => "incomplete",
                _ => "stop",
            },
            "turn complete",
        );

        let done_json = serde_json::json!({
            "status": status,
            "message_id": assistant_msg_id,
            "content": accumulated,
            "paused": paused_for_user,
            "finish_reason": match finish_reason {
                Some(crate::providers::traits::FinishReason::Length) => "length",
                Some(crate::providers::traits::FinishReason::Incomplete) => "incomplete",
                _ => "stop",
            },
            // Provider-reported reasoning-token count for the last pass that
            // reported one (content-free metadata; never the reasoning itself).
            "reasoning_tokens": reasoning_tokens,
            // Model-weighted usage summary for this turn. `credits` is a decimal
            // convenience value; `micro_credits` is the exact stored integer.
            "usage": {
                "passes": usage_recorder.passes_recorded(),
                "micro_credits": turn_micro_credits,
                "credits": crate::usage::accounting::micro_credits_to_credits(turn_micro_credits),
                "rate_version": usage_recorder.rate().rate_version,
                "auto_routed": auto_routed,
            },
        });
        yield Ok(Event::default().event("done").data(done_json.to_string()));
    }
}

/// Parse a tool's raw arguments JSON; on malformed input return an empty object
/// so the registry's own validation reports a precise error.
/// True when `text` reads as a FINISHED thought (ends on terminal punctuation or a
/// closing delimiter). Used to tell a restatement (replace the previous pass) from
/// a continuation (append to it) after a completion nudge.
fn ends_sentence(text: &str) -> bool {
    text.chars()
        .rev()
        .find(|c| !c.is_whitespace())
        .map(|c| {
            matches!(
                c,
                '.' | '!' | '?' | '\u{2026}' | ')' | ']' | '}' | '"' | '*' | '`' | ':' | ';'
            )
        })
        .unwrap_or(false)
}

fn parse_args(raw: &str) -> serde_json::Value {
    serde_json::from_str(raw.trim()).unwrap_or_else(|_| serde_json::json!({}))
}

/// Parse a tool call's raw argument JSON into a bounded object suitable for the
/// activity UI. Only short scalar values are kept (a query, a filename, a role);
/// large payloads (file contents, base64 images) are dropped so the SSE frame
/// stays small and nothing sensitive is echoed back.
fn bounded_args(raw: &str) -> serde_json::Value {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(raw) else {
        return serde_json::Value::Null;
    };
    let Some(obj) = value.as_object() else {
        return serde_json::Value::Null;
    };
    let mut out = serde_json::Map::new();
    for (k, v) in obj {
        match v {
            // Never echo an inline data URL (image/attachment payload) even when
            // it is short: it is never useful in the activity line.
            serde_json::Value::String(s) if s.len() <= 200 && !s.starts_with("data:") => {
                out.insert(k.clone(), serde_json::Value::String(s.clone()));
            }
            serde_json::Value::Number(n) => {
                out.insert(k.clone(), serde_json::Value::Number(n.clone()));
            }
            serde_json::Value::Bool(b) => {
                out.insert(k.clone(), serde_json::Value::Bool(*b));
            }
            _ => {}
        }
    }
    serde_json::Value::Object(out)
}

/// Whether an ULTRA stage's restated answer may REPLACE the current answer.
///
/// The stages are asked to reply with the final answer only, but a model may
/// instead reply with a short meta-comment ("Everything checks out."). Adopting
/// that would silently destroy a good answer, so a replacement must be
/// non-empty and not drastically shorter than what it replaces.
fn ultra_replacement_is_plausible(current: &str, candidate: &str) -> bool {
    let candidate_len = candidate.trim().chars().count();
    if candidate_len == 0 {
        return false;
    }
    if candidate_len >= ULTRA_MIN_REPLACEMENT_CHARS {
        return true;
    }
    let current_len = current.trim().chars().count();
    (candidate_len as f64) >= (current_len as f64) * ULTRA_MIN_REPLACEMENT_RATIO
}

/// Maximum characters of ONE attachment folded into the model context. A large
/// source file must not consume the whole window; the model can still read the
/// rest through the `file_analysis` tool.
const MAX_FOLDED_CHARS_PER_FILE: usize = 60_000;
/// Maximum characters of ALL attachments folded into one turn's context.
const MAX_FOLDED_CHARS_TOTAL: usize = 180_000;

/// Extract the human-readable text of an in-memory attachment, or `None` if the
/// attachment is not a safely-decodable text format (images, PDFs, etc.). Used to
/// fold text file contents into the conversation so the model can answer. In-memory
/// only; never persisted. Mirrors file_analysis's allowlist.
fn attachment_text(a: &GenerateAttachment) -> Option<String> {
    if a.bytes.len() > 15 * 1024 * 1024 {
        return None;
    }
    let mime = a.mime.to_ascii_lowercase();
    // Any text/* subtype is decodable (code files report text/x-python, …).
    let is_text_mime = mime.starts_with("text/")
        || matches!(
            mime.as_str(),
            "application/json"
                | "application/x-json"
                | "application/xml"
                | "application/javascript"
                | "application/toml"
                | "application/graphql"
                | "application/manifest+json"
                | "application/x-sh"
        );
    if !is_text_mime {
        // Fall back to the extension for files the browser typed generically.
        let lower = a.name.to_ascii_lowercase();
        let known_ext = [
            ".txt",
            ".csv",
            ".tsv",
            ".md",
            ".markdown",
            ".json",
            ".jsonl",
            ".ndjson",
            ".xml",
            ".yaml",
            ".yml",
            ".toml",
            ".ini",
            ".cfg",
            ".conf",
            ".log",
            ".html",
            ".htm",
            ".css",
            ".scss",
            ".sass",
            ".less",
            ".js",
            ".mjs",
            ".cjs",
            ".jsx",
            ".ts",
            ".tsx",
            ".py",
            ".rb",
            ".go",
            ".rs",
            ".java",
            ".kt",
            ".kts",
            ".c",
            ".h",
            ".cpp",
            ".hpp",
            ".cc",
            ".cs",
            ".php",
            ".swift",
            ".scala",
            ".lua",
            ".r",
            ".pl",
            ".sh",
            ".bash",
            ".zsh",
            ".ps1",
            ".bat",
            ".cmd",
            ".sql",
            ".graphql",
            ".gql",
            ".proto",
            ".prisma",
            ".vue",
            ".svelte",
            ".tex",
            ".rst",
            ".adoc",
            ".diff",
            ".patch",
            ".env",
            ".gitignore",
        ];
        if !known_ext.iter().any(|e| lower.ends_with(e)) {
            return None;
        }
    }
    if a.bytes.iter().take(4096).any(|&b| b == 0) {
        return None; // clearly binary despite the MIME
    }
    String::from_utf8(a.bytes.clone()).ok()
}

/// Rebuild a `data:<mime>;base64,<bytes>` URL from an in-memory attachment so a
/// vision-capable provider can receive the image as media. Only the reference is
/// passed to the provider; the bytes are still never persisted.
fn attachment_data_url(a: &GenerateAttachment) -> String {
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&a.bytes);
    format!("data:{};base64,{}", a.mime, b64)
}

/// Fire-and-forget cleanup: if a generation's stream is dropped without a normal
/// settle (e.g. the HTTP client disconnected mid-stream), settle the reservation
/// as Cancelled so the user's concurrency slot is freed immediately instead of
/// lingering until the reservation's hard expiry.
struct ReservationGuard {
    db: SqlitePool,
    user_id: i64,
    request_id: String,
    flag: Arc<std::sync::atomic::AtomicBool>,
}

impl Drop for ReservationGuard {
    fn drop(&mut self) {
        if self.flag.load(std::sync::atomic::Ordering::SeqCst) {
            return; // already settled by the normal path
        }
        let db = self.db.clone();
        let user_id = self.user_id;
        let request_id = self.request_id.clone();
        tokio::spawn(async move {
            if let Err(e) =
                usage::settle_generation(&db, user_id, &request_id, Outcome::Cancelled).await
            {
                tracing::warn!(error = %e, "failed to settle cancelled reservation on disconnect");
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::{effort_mode_instruction, ultra_replacement_is_plausible};

    #[test]
    fn effort_modes_each_shape_the_approach() {
        // LOW must de-emphasize planning/tools/delegation (speed-first).
        let low = effort_mode_instruction(Some("low"));
        assert!(low.contains("speed"));
        assert!(low.contains("Do NOT plan"));
        assert!(low.contains("do NOT delegate"));
        assert!(low.contains("just answer"));

        // MEDIUM is balanced: tools when useful + verify important results.
        let med = effort_mode_instruction(Some("medium"));
        assert!(med.contains("MEDIUM"));
        assert!(med.contains("verify important results"));
        assert!(med.contains("when a tool is unnecessary") || med.contains("unnecessary"));

        // HIGH is thorough: plan, research, delegate.
        let high = effort_mode_instruction(Some("high"));
        assert!(high.contains("briefly plan"));
        assert!(high.contains("web_search"));
        assert!(high.contains("parallel delegation"));

        // ULTRA is genuinely multi-stage: plan -> execute -> verify -> final.
        let ultra = effort_mode_instruction(Some("ultra"));
        assert!(ultra.contains("multi-stage"));
        assert!(ultra.contains("numbered PLAN"));
        assert!(ultra.contains("VERIFY"));
        assert!(ultra.contains("task engine"));
        // Simple questions still get direct answers in every mode.
        assert!(ultra.contains("simple question gets a direct answer"));

        // Unknown / unset → empty (no injected framing).
        assert_eq!(effort_mode_instruction(None), "");
        assert_eq!(effort_mode_instruction(Some("bogus")), "");
    }

    #[test]
    fn ultra_stage_output_only_replaces_the_answer_when_plausible() {
        let answer = "A".repeat(400);
        // A restated/improved answer of comparable size replaces the current one.
        assert!(ultra_replacement_is_plausible(&answer, &"B".repeat(400)));
        assert!(ultra_replacement_is_plausible(&answer, &"B".repeat(150)));
        // A short meta-comment ("Everything checks out.") must never replace it.
        assert!(!ultra_replacement_is_plausible(
            &answer,
            "Everything checks out."
        ));
        // An empty stage reply is not a replacement.
        assert!(!ultra_replacement_is_plausible(&answer, "   "));
        // A genuinely concise corrected answer is still accepted.
        assert!(ultra_replacement_is_plausible(
            &"x".repeat(40),
            &"y".repeat(130)
        ));
    }

    #[test]
    fn bounded_args_keeps_short_scalars_and_drops_payloads() {
        // A query/filename survives; a large content blob and base64 image do not.
        let raw = serde_json::json!({
            "query": "weather in Reading PA",
            "name": "index.html",
            "max_results": 5,
            "include_answer": true,
            "content": "x".repeat(5000),
            "image": "data:image/png;base64,AAAA",
            "nested": { "a": 1 }
        })
        .to_string();
        let out = super::bounded_args(&raw);
        assert_eq!(out["query"], "weather in Reading PA");
        assert_eq!(out["name"], "index.html");
        assert_eq!(out["max_results"], 5);
        assert_eq!(out["include_answer"], true);
        // Large strings and non-scalars are dropped so the SSE frame stays small.
        assert!(out.get("content").is_none());
        assert!(out.get("image").is_none());
        assert!(out.get("nested").is_none());
        // Malformed input is null, never a panic.
        assert!(super::bounded_args("not json").is_null());
    }
}
