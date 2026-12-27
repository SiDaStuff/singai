//! The provider interface.
//!
//! A provider abstracts a remote inference service. The chat layer depends only
//! on [`Provider`] and never on a concrete provider type, so adding a new
//! provider is a matter of implementing the trait and wiring it into the
//! registry in [`super::mod`]'s constructor.

use std::collections::HashMap;
use std::sync::Arc;

use async_trait::async_trait;

/// A single model descriptor in a provider's catalog.
#[derive(Debug, Clone)]
pub struct ModelInfo {
    pub provider: String,
    pub model_identifier: String,
    pub display_name: String,
    pub supports_streaming: bool,
    /// Arbitrary capability flags (e.g. `"vision"`).
    pub capabilities: Vec<String>,
}

/// A request for a chat completion.
#[derive(Debug, Clone)]
pub struct ChatRequest {
    /// Request displayable milestones only on interactive turns, independently of tool access.
    pub public_progress: bool,
    pub model: String,
    pub messages: Vec<ChatMessage>,
    /// Overrides the user's default output-token cap; `None` means the
    /// server-side default applies.
    pub max_output_tokens: Option<u64>,
    /// Ask the model to reason more ("think more") before answering. Legacy;
    /// prefer `reasoning_effort`.
    pub think_more: bool,
    /// Provider reasoning effort. Common values include "low", "medium",
    /// "high", "xhigh", and "max"; adapters may pass through model-specific
    /// values. `None` leaves reasoning at the provider default.
    pub reasoning_effort: Option<String>,
    /// The tools the model may call (JSON-schema descriptors). `None`/empty
    /// disables tool calling for this request.
    pub tools: Option<Vec<ToolSpec>>,
}

/// Descriptor for a tool the model may invoke. Mirrors the OpenAI function spec.
#[derive(Debug, Clone)]
pub struct ToolSpec {
    /// The tool id in the registry (e.g. `"calculator"`, `"web_search"`).
    pub name: String,
    /// Human description the model can read to decide when to call it.
    pub description: String,
    /// JSON Schema describing the arguments the tool expects.
    pub parameters: serde_json::Value,
}

impl ToolSpec {
    /// Build the OpenAI `tools`-array entry for this spec.
    pub fn to_openai(&self) -> serde_json::Value {
        serde_json::json!({
            "type": "function",
            "function": {
                "name": self.name,
                "description": self.description,
                "parameters": self.parameters,
            }
        })
    }
}

/// A completed tool call the model proposed. The adapter assembles incremental
/// fragments (OpenAI streams `tool_calls` piecewise) into this complete form.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderToolCall {
    pub id: String,
    pub name: String,
    /// Raw JSON argument string exactly as the model produced it; the caller
    /// parses it (validating) before execution.
    pub arguments: String,
}

#[derive(Debug, Clone)]
pub struct ChatMessage {
    pub role: ChatRole,
    pub content: String,
    /// Tool-call metadata for assistant messages that propose function calls.
    pub tool_calls: Option<Vec<ProviderToolCall>>,
    /// Tool-id this (tool role) message is the result for.
    pub tool_call_id: Option<String>,
    pub name: Option<String>,
    /// Inline image attachments (data: URLs) for vision-capable providers. Held
    /// in memory only; never persisted.
    pub images: Vec<String>,
}

impl ChatMessage {
    pub fn new(role: ChatRole, content: impl Into<String>) -> Self {
        ChatMessage {
            role,
            content: content.into(),
            tool_calls: None,
            tool_call_id: None,
            name: None,
            images: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChatRole {
    System,
    User,
    Assistant,
    Tool,
}

impl ChatRole {
    pub fn as_str(&self) -> &'static str {
        match self {
            ChatRole::System => "system",
            ChatRole::User => "user",
            ChatRole::Assistant => "assistant",
            ChatRole::Tool => "tool",
        }
    }
}

/// Why the provider ended a streaming completion. Distinguishes a clean stop from
/// an output-limit truncation (so the UI can offer Continue) and from errors/EOF.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FinishReason {
    /// Explicit endpoint completion (finish_reason=stop, response.completed, or
    /// the Chat Completions [DONE] marker). Raw EOF is never a clean stop.
    Stop,
    /// Hit the maximum output tokens (finish_reason=length) — the answer is
    /// truncated and the user should be offered Continue.
    Length,
    /// The upstream ended unusually (EOF without a clean signal). Incomplete.
    Incomplete,
}

/// Wait for explicit cancellation. Some non-cancellable callers use a closed
/// false watch channel; do not spin on it or mistake it for a user stop.
pub async fn wait_for_cancellation(cancellation: &mut tokio::sync::watch::Receiver<bool>) {
    loop {
        if *cancellation.borrow_and_update() {
            return;
        }
        if cancellation.changed().await.is_err() {
            if *cancellation.borrow() {
                return;
            }
            std::future::pending::<()>().await;
        }
    }
}

/// A single chunk of a streamed completion.
#[derive(Debug, Clone)]
pub enum StreamEvent {
    /// A text delta (the final response content).
    Delta(String),
    /// Provider signalled reasoning without a public summary. Contains no text.
    ThinkingStarted,
    /// Public reasoning summary, separate from the final answer.
    Thinking(String),
    /// Activity metadata only. This event must never trigger tool execution.
    ToolProgress {
        index: usize,
        /// May arrive after the name. Stable by the execution handoff.
        id: Option<String>,
        name: String,
        file: Option<String>,
        lines: Option<usize>,
        query: Option<String>,
        command: Option<String>,
    },
    /// The model proposed a tool call (fully assembled by the adapter from the
    /// streamed fragments). The caller is expected to run it and feed the result
    /// back in a follow-up request.
    ToolCall(ProviderToolCall),
    /// The completion is done; carries final usage if the provider reports it.
    /// `reasoning_tokens` is the provider's count of thinking tokens when it
    /// reports one (e.g. `usage.completion_tokens_details.reasoning_tokens`);
    /// `None` when the provider doesn't separate them.
    ///
    /// `cached_input_tokens` is the provider's count of prompt tokens served from
    /// its prompt cache (e.g. `usage.prompt_tokens_details.cached_tokens`). It is
    /// a SUBSET of `input_tokens`, never an additional bucket.
    Done {
        input_tokens: Option<u64>,
        output_tokens: Option<u64>,
        reasoning_tokens: Option<u64>,
        cached_input_tokens: Option<u64>,
        finish_reason: FinishReason,
    },
}

/// Result of a non-streamed completion.
#[derive(Debug, Clone)]
pub struct ChatCompletion {
    pub content: String,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    /// Provider-reported reasoning (thinking) token count, when separated.
    pub reasoning_tokens: Option<u64>,
    /// Provider-reported cached prompt tokens (a subset of `input_tokens`).
    pub cached_input_tokens: Option<u64>,
}

impl ChatCompletion {
    /// Output tokens per second for this completion, when both the wall-clock
    /// latency and an output-token count are known. Used by the benchmarker to
    /// derive a model's measured speed from real, non-streamed calls. Deliberately
    /// takes latency as an argument rather than storing it on the struct so every
    /// existing provider constructor stays unchanged.
    pub fn tokens_per_sec(&self, latency_ms: u128) -> Option<f64> {
        let out = self.output_tokens? as f64;
        if latency_ms == 0 {
            return None;
        }
        Some(out / (latency_ms as f64 / 1000.0))
    }
}

/// Structured HTTP rejection. Retrying an unchanged oversized/invalid prompt or
/// bad credential cannot succeed; keep that fact separate from human error text.
#[derive(Debug)]
pub struct ProviderHttpError {
    pub status: u16,
    pub message: String,
}

impl std::fmt::Display for ProviderHttpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for ProviderHttpError {}

pub fn retryable_provider_error(error: &anyhow::Error) -> bool {
    error
        .downcast_ref::<ProviderHttpError>()
        .is_none_or(|http| http.status == 429 || http.status >= 500)
}

/// A provider's availability signal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProviderStatus {
    Configured,
    NotConfigured,
    OutOfService,
}

/// Human-facing reason when a provider cannot be used.
#[derive(Debug, Clone)]
pub struct ProviderAvailability {
    pub status: ProviderStatus,
    pub message: String,
}

/// The core provider abstraction.
#[async_trait]
pub trait Provider: Send + Sync {
    /// The stable provider key (e.g. `"logfare"`, `"freeinference"`, or any
    /// admin-defined endpoint name). Owned rather than `&'static str` so the
    /// admin can create endpoints at runtime without leaking memory.
    fn name(&self) -> &str;

    /// Return the catalog of models this provider can serve.
    async fn models(&self) -> anyhow::Result<Vec<ModelInfo>>;

    /// Whether this provider is currently usable (configured + authorized).
    fn availability(&self) -> ProviderAvailability;

    /// Transient-failure retries performed by the most recent request. Providers
    /// that retry internally report them so the accounting layer can record each
    /// retried attempt as a `retry` pass. Defaults to 0 (no internal retries).
    fn retries_last_call(&self) -> usize {
        0
    }

    /// Whether the most recent failed attempt was **confirmed unprocessed** by the
    /// provider (a 429/503 rejection or a connection that never opened), as
    /// opposed to an ambiguous failure that may have consumed tokens. Defaults to
    /// `false` (treat failures as ambiguous, never silently free).
    fn last_failure_rejected(&self) -> bool {
        false
    }

    /// For a failover chain: the concrete `provider/identifier` that served the
    /// most recent successful call, so callers can attribute the turn (usage,
    /// measured speed) to the model that actually answered. `None` for ordinary
    /// single-model providers.
    fn last_served_ref(&self) -> Option<String> {
        None
    }

    /// Run a non-streamed chat completion.
    async fn complete(&self, request: ChatRequest) -> anyhow::Result<ChatCompletion>;

    /// Stream a chat completion. The returned stream yields [`StreamEvent`]s.
    ///
    /// The `cancellation` future, when polled to completion, asks the upstream
    /// provider to cancel (for HTTP providers this is usually an abort of the
    /// request body).
    async fn stream(
        &self,
        request: ChatRequest,
        cancellation: tokio::sync::watch::Receiver<bool>,
    ) -> anyhow::Result<futures::stream::BoxStream<'static, anyhow::Result<StreamEvent>>>;
}

/// Convenience re-export used across the backend.
pub type ProviderBox = Arc<dyn Provider>;

/// Registry mapping provider keys to instances.
pub type ProviderRegistry = HashMap<String, ProviderBox>;

#[async_trait]
impl Provider for ProviderBox {
    fn name(&self) -> &str {
        (**self).name()
    }

    async fn models(&self) -> anyhow::Result<Vec<ModelInfo>> {
        (**self).models().await
    }

    fn availability(&self) -> ProviderAvailability {
        (**self).availability()
    }

    fn retries_last_call(&self) -> usize {
        (**self).retries_last_call()
    }

    fn last_failure_rejected(&self) -> bool {
        (**self).last_failure_rejected()
    }

    fn last_served_ref(&self) -> Option<String> {
        (**self).last_served_ref()
    }

    async fn complete(&self, request: ChatRequest) -> anyhow::Result<ChatCompletion> {
        (**self).complete(request).await
    }

    async fn stream(
        &self,
        request: ChatRequest,
        cancellation: tokio::sync::watch::Receiver<bool>,
    ) -> anyhow::Result<futures::stream::BoxStream<'static, anyhow::Result<StreamEvent>>> {
        (**self).stream(request, cancellation).await
    }
}
