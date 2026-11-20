//! Shared OpenAI-compatible Bearer API-key provider adapter.
//!
//! Every inference endpoint Sing AI talks to (Logfare, FreeInference, and any
//! endpoint an administrator adds) speaks the OpenAI chat-completions protocol
//! (Bearer `Authorization`, `/chat/completions` SSE with `delta`
//! `content`/`reasoning_content`/`tool_calls`). This single parameterized adapter
//! drives all of them, so the incremental line-based parser, tool-call assembler,
//! and error handling are written and tested once.
//!
//! Endpoint identity (name, label, base URL, key, default model, timeout, retries,
//! extra headers) is supplied by the caller — normally from the admin-managed
//! `provider_connections` table — so adding a provider is a data change, not a
//! code change.
//!
//! Scope: owner-authorized, development-only, **single-owner** private testing.
//! A single API key per endpoint is read exclusively in the Rust backend and used
//! with `Authorization: Bearer <key>`. It is never exposed to the frontend,
//! included in logs, surfaced in errors, or placed in responses.
//!
//! Multi-user shared-key inference is intentionally disabled. Per-provider
//! authorization and usage terms are respected; no undocumented endpoints or
//! auth flows are invented. Live inference only runs when the owner has set a
//! genuinely authorized key and an authorized test returns a real stream.

use async_trait::async_trait;
use futures::stream::BoxStream;
use futures::{Stream, StreamExt};
use reqwest::StatusCode;
use tokio::sync::watch;

use super::traits::*;

/// Per-endpoint identity used for availability messages and error labels.
#[derive(Debug, Clone)]
struct ProviderMeta {
    /// Stable provider key (e.g. `"logfare"`, `"freeinference"`, or an
    /// admin-defined endpoint name).
    name: String,
    /// Human label used in error strings (e.g. `"Logfare"`).
    label: String,
}

/// A single-owner, OpenAI-compatible, Bearer-authenticated provider.
pub struct OpenAiCompatProvider {
    meta: ProviderMeta,
    api_key: String,
    base_url: String,
    default_model: String,
    retry_count: usize,
    /// Extra request headers an endpoint may require (e.g. an organization id or
    /// a vendor-specific API-version header). Never logged.
    extra_headers: Vec<(String, String)>,
    client: reqwest::Client,
}

/// Logfare provider (development, owner-only).
pub type LogfareProvider = OpenAiCompatProvider;
/// FreeInference provider (development, owner-only).
pub type FreeInferenceProvider = OpenAiCompatProvider;

/// Everything needed to construct one OpenAI-compatible endpoint.
#[derive(Debug, Clone)]
pub struct EndpointConfig {
    /// Stable provider key (matches `models.provider`).
    pub name: String,
    /// Human label for errors (defaults to a title-cased name).
    pub label: Option<String>,
    pub api_key: String,
    pub base_url: String,
    pub default_model: String,
    pub timeout: std::time::Duration,
    pub retry_count: usize,
    /// Extra headers to send with every request.
    pub extra_headers: Vec<(String, String)>,
}

impl EndpointConfig {
    /// Build a config with sensible defaults for a named endpoint.
    pub fn new(
        name: impl Into<String>,
        api_key: impl Into<String>,
        base_url: impl Into<String>,
    ) -> Self {
        let name = name.into();
        EndpointConfig {
            label: None,
            default_model: format!("{name}/auto"),
            name,
            api_key: api_key.into(),
            base_url: base_url.into(),
            timeout: std::time::Duration::from_secs(120),
            retry_count: 3,
            extra_headers: Vec::new(),
        }
    }
}

impl OpenAiCompatProvider {
    /// Construct a Logfare provider (owner's Bearer key).
    pub fn logfare(api_key: String, base_url: String, default_model: String) -> Self {
        Self::from_endpoint(EndpointConfig {
            label: Some("Logfare".into()),
            ..EndpointConfig::new("logfare", api_key, base_url)
        })
        .with_default_model(default_model)
    }

    /// Construct a FreeInference provider (owner's Bearer key).
    pub fn freeinference(api_key: String, base_url: String, default_model: String) -> Self {
        Self::from_endpoint(EndpointConfig {
            label: Some("FreeInference".into()),
            ..EndpointConfig::new("freeinference", api_key, base_url)
        })
        .with_default_model(default_model)
    }

    /// Construct from a fully-specified endpoint (the admin-managed path).
    pub fn from_endpoint(cfg: EndpointConfig) -> Self {
        let label = cfg.label.clone().unwrap_or_else(|| title_case(&cfg.name));
        let client = reqwest::Client::builder()
            .connect_timeout(cfg.timeout)
            .timeout(cfg.timeout)
            .pool_idle_timeout(std::time::Duration::from_secs(60))
            .build()
            .expect("reqwest client build");
        OpenAiCompatProvider {
            meta: ProviderMeta {
                name: cfg.name,
                label,
            },
            api_key: cfg.api_key,
            base_url: cfg.base_url.trim_end_matches('/').to_string(),
            default_model: cfg.default_model,
            retry_count: cfg.retry_count.max(1),
            extra_headers: cfg.extra_headers,
            client,
        }
    }

    /// Backwards-compatible constructor used by older call sites/tests.
    pub fn configured(
        name: &str,
        api_key: String,
        base_url: String,
        default_model: String,
        timeout: std::time::Duration,
        retry_count: usize,
    ) -> Self {
        Self::from_endpoint(EndpointConfig {
            name: name.to_string(),
            label: None,
            api_key,
            base_url,
            default_model,
            timeout,
            retry_count,
            extra_headers: Vec::new(),
        })
    }

    fn with_default_model(mut self, model: String) -> Self {
        if !model.trim().is_empty() {
            self.default_model = model;
        }
        self
    }

    fn url(&self, path: &str) -> String {
        format!("{}{}", self.base_url, path)
    }

    /// Apply the endpoint's extra headers to a request builder.
    fn with_headers(&self, mut req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        for (k, v) in &self.extra_headers {
            req = req.header(k.as_str(), v.as_str());
        }
        req
    }

    /// Build the JSON body for a completion request. `stream` toggles SSE.
    fn body(&self, request: &ChatRequest, stream: bool) -> serde_json::Value {
        let messages: Vec<serde_json::Value> = request
            .messages
            .iter()
            .map(|m| {
                // For vision-capable models, attach inline images (data: URLs) as
                // OpenAI `image_url` content parts alongside the text. Images are
                // in-memory only and never persisted.
                let content = if m.images.is_empty() {
                    serde_json::json!(m.content)
                } else {
                    let mut parts: Vec<serde_json::Value> = Vec::with_capacity(1 + m.images.len());
                    if !m.content.trim().is_empty() {
                        parts.push(serde_json::json!({ "type": "text", "text": m.content }));
                    }
                    for img in &m.images {
                        parts.push(serde_json::json!({
                            "type": "image_url",
                            "image_url": { "url": img }
                        }));
                    }
                    serde_json::Value::Array(parts)
                };
                let mut msg = serde_json::json!({
                    "role": m.role.as_str(),
                    "content": content,
                });
                if let Some(tc) = &m.tool_calls {
                    // Assistant message that proposed function calls.
                    if let Some(obj) = msg.as_object_mut() {
                        let calls: Vec<serde_json::Value> = tc
                            .iter()
                            .map(|c| {
                                serde_json::json!({
                                    "id": c.id,
                                    "type": "function",
                                    "function": {
                                        "name": c.name,
                                        "arguments": c.arguments,
                                    }
                                })
                            })
                            .collect();
                        obj.insert("tool_calls".to_string(), serde_json::Value::Array(calls));
                    }
                }
                if m.role == ChatRole::Tool {
                    if let Some(obj) = msg.as_object_mut() {
                        if let Some(id) = &m.tool_call_id {
                            obj.insert("tool_call_id".to_string(), serde_json::json!(id));
                        }
                    }
                }
                if let Some(n) = &m.name {
                    if let Some(obj) = msg.as_object_mut() {
                        obj.insert("name".to_string(), serde_json::json!(n));
                    }
                }
                msg
            })
            .collect();

        let mut body = serde_json::json!({
            "model": self.default_model,
            "messages": messages,
            "stream": stream,
        });
        if let Some(tools) = &request.tools {
            if !tools.is_empty() {
                if let Some(obj) = body.as_object_mut() {
                    obj.insert(
                        "tools".to_string(),
                        serde_json::Value::Array(tools.iter().map(|t| t.to_openai()).collect()),
                    );
                    obj.insert("tool_choice".to_string(), serde_json::json!("auto"));
                }
            }
        }
        // Send the requested reasoning effort. "ultra" uses high effort here (the
        // extra self-check/refine loop lives in the chat generator).
        //
        // Thinking mode is deliberately LEFT TO THE PROVIDER DEFAULT (no explicit
        // `thinking` field is sent): every live observation on the configured
        // DeepSeek V4 Flash relay shows reasoning active by default whenever an
        // effort is set, and an extra unknown field risks strict-validation 400s
        // on other OpenAI-compatible providers. Verified 2026-11-18.
        if let Some(level) = request
            .reasoning_effort
            .as_deref()
            .or(if request.think_more {
                Some("high")
            } else {
                None
            })
        {
            let effort = match level {
                "ultra" => "high",
                other => other,
            };
            if let Some(obj) = body.as_object_mut() {
                obj.insert("reasoning_effort".to_string(), serde_json::json!(effort));
            }
        }
        body
    }

    /// Perform an OpenAI-compatible chat-completions POST with bounded retry-on-
    /// transient-failure backoff. On a retriable status (429 or 5xx) it waits an
    /// increasing interval (`backoff_base_ms * 2^attempt`) and retries, up to
    /// `MAX_ATTEMPTS` total tries; if the provider is still failing it returns the
    /// last response so the caller surfaces a clean error. Permanent errors (4xx
    /// other than 429) return immediately. Cancellation short-circuits the sleep.
    async fn post_chat(
        &self,
        url: &str,
        body: &serde_json::Value,
        cancellation: &mut watch::Receiver<bool>,
        backoff_base_ms: u64,
    ) -> anyhow::Result<reqwest::Response> {
        let max_attempts = self.retry_count.max(1);

        let mut last_resp: Option<reqwest::Response> = None;
        for attempt in 0..max_attempts {
            let resp = self
                .with_headers(self.client.post(url).bearer_auth(&self.api_key))
                .json(body)
                .send()
                .await
                .map_err(|e| anyhow::anyhow!("{} request failed: {e}", self.meta.label))?;
            let status = resp.status();
            if status == StatusCode::OK {
                return Ok(resp);
            }
            // Non-retriable (auth, validation, not-found, too-large, etc.) → stop.
            if status != StatusCode::TOO_MANY_REQUESTS && !status.is_server_error() {
                return Ok(resp);
            }
            // Transient (429 / 5xx): back off and retry, or hand back the response
            // on the final attempt so the caller can emit a clean error.
            last_resp = Some(resp);
            if attempt + 1 == max_attempts {
                break;
            }
            let wait = std::time::Duration::from_millis(backoff_base_ms << attempt);
            if *cancellation.borrow() {
                break;
            }
            tokio::time::sleep(wait).await;
        }
        last_resp.ok_or_else(|| anyhow::anyhow!("{} request failed", self.meta.label))
    }
}

#[async_trait]
impl Provider for OpenAiCompatProvider {
    fn name(&self) -> &str {
        &self.meta.name
    }

    async fn models(&self) -> anyhow::Result<Vec<ModelInfo>> {
        Ok(vec![ModelInfo {
            provider: self.meta.name.clone(),
            model_identifier: "auto".into(),
            display_name: "auto".into(),
            supports_streaming: true,
            capabilities: vec!["chat".into(), "streaming".into()],
        }])
    }

    fn availability(&self) -> ProviderAvailability {
        ProviderAvailability {
            status: ProviderStatus::Configured,
            message: format!(
                "{} provider active (development, owner-only)",
                self.meta.label
            ),
        }
    }

    async fn complete(&self, request: ChatRequest) -> anyhow::Result<ChatCompletion> {
        let body = self.body(&request, false);
        let url = self.url("/chat/completions");

        let mut cancel_complete = watch::channel(false).1;
        let resp = self
            .post_chat(&url, &body, &mut cancel_complete, 1000)
            .await?;

        let status = resp.status();
        if status != StatusCode::OK {
            let text = resp.text().await.unwrap_or_default();
            return Err(self.http_error(status, &text));
        }

        let payload: serde_json::Value = resp
            .json()
            .await
            .map_err(|e| anyhow::anyhow!("{} invalid JSON: {e}", self.meta.label))?;

        let content = payload
            .pointer("/choices/0/message/content")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let input_tokens = payload
            .pointer("/usage/prompt_tokens")
            .and_then(|v| v.as_u64());
        let output_tokens = payload
            .pointer("/usage/completion_tokens")
            .and_then(|v| v.as_u64());
        let reasoning_tokens = reasoning_tokens_from(&payload);
        let cached_input_tokens = cached_input_tokens_from(&payload);

        Ok(ChatCompletion {
            content,
            input_tokens,
            output_tokens,
            reasoning_tokens,
            cached_input_tokens,
        })
    }

    async fn stream(
        &self,
        request: ChatRequest,
        cancellation: watch::Receiver<bool>,
    ) -> anyhow::Result<BoxStream<'static, anyhow::Result<StreamEvent>>> {
        let body = self.body(&request, true);
        let url = self.url("/chat/completions");

        let mut cancel_retry = cancellation.clone();
        let resp = self.post_chat(&url, &body, &mut cancel_retry, 1000).await?;

        let status = resp.status();
        if status != StatusCode::OK {
            let retry_after = resp
                .headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok())
                .map(|s| s.to_string());
            let text = resp.text().await.unwrap_or_default();
            return Err(self.http_error_with_retry(status, &text, retry_after.as_deref()));
        }

        let input_tokens: Option<u64> = None;
        // Development diagnostics — timestamps only, no credentials/messages.
        tracing::debug!(
            provider = self.meta.name,
            step = "provider_request_begins",
            "stream diag"
        );
        let stream = stream_openai_events(resp, cancellation, input_tokens, self.meta.name.clone());
        Ok(Box::pin(stream))
    }
}

/// Turn an upstream response body into a [`StreamEvent`] stream.
///
/// Parses OpenAI-compatible SSE **incrementally and line-by-line**.
///
/// A `data: <json>` line is forwarded as soon as its newline arrives — it does
/// not wait for the blank-line frame terminator, which is what makes tokens
/// appear progressively instead of in a burst. Network chunk boundaries are not
/// assumed to align with SSE event boundaries: a partial line at the end of a
/// chunk is held back until the rest arrives, and many events inside one chunk
/// are all processed. Only complete lines are decoded to UTF-8, so multi-byte
/// characters split across chunks are preserved (never lossily replaced). Both
/// `\n` and `\r\n` line endings are accepted.
///
/// Cancellation is checked on every chunk. No retries: a failed upstream yields
/// an error so the caller can refund an un-consumed reservation.
fn stream_openai_events(
    resp: reqwest::Response,
    mut cancellation: watch::Receiver<bool>,
    input_tokens: Option<u64>,
    provider: String,
) -> impl Stream<Item = anyhow::Result<StreamEvent>> + Send {
    let byte_stream = resp.bytes_stream();

    async_stream::try_stream! {
        futures::pin_mut!(byte_stream);
        let mut line_buf: Vec<u8> = Vec::with_capacity(256);
        let mut output_tokens: Option<u64> = None;
        let mut reasoning_tokens: Option<u64> = None;
        let mut cached_input_tokens: Option<u64> = None;
        let mut finish_reason: Option<crate::providers::traits::FinishReason> = None;
        // Set when a valid terminal finish signal (stop / length / tool-calls) was
        // received, so an EOF without the `[DONE]` marker is still a clean finish
        // and is NOT mislabelled as incomplete.
        let mut terminal_completed = false;
        let mut tool_assembler = ToolCallAssembler::default();
        let mut first_upstream_bytes = true;
        let mut first_content_event = true;

        loop {
            if *cancellation.borrow() {
                break;
            }
            let next = tokio::select! {
                _ = cancellation.changed() => {
                    if *cancellation.borrow() { break; }
                    continue;
                }
                c = byte_stream.next() => c,
            };

            let eof = next.is_none();
            if let Some(chunk) = next {
                let chunk = chunk
                    .map_err(|e| anyhow::anyhow!("{provider} stream error: {e}"))?;
                if first_upstream_bytes {
                    first_upstream_bytes = false;
                    tracing::debug!(provider, step = "first_upstream_bytes", "stream diag");
                }
                line_buf.extend_from_slice(&chunk);
            }

            // Process every complete line; hold any trailing partial line for the
            // next chunk (preserves split UTF-8 and events split across chunks).
            while let Some(end) = find_line_end(&line_buf) {
                let mut line: Vec<u8> = line_buf.drain(..end).collect();
                if line.last() == Some(&b'\r') {
                    line.pop(); // CRLF
                }
                for outcome in parse_data_line(&line, &mut output_tokens, &mut reasoning_tokens, &mut cached_input_tokens, &mut tool_assembler).events {
                match outcome {
                    LineOutcome::Delta(text) => {
                        if first_content_event {
                            first_content_event = false;
                            tracing::debug!(provider, step = "first_content_event_parsed", "stream diag");
                        }
                        yield StreamEvent::Delta(text);
                    }
                    LineOutcome::Thinking(text) => {
                        yield StreamEvent::Thinking(text);
                    }
                    LineOutcome::ToolCalls(calls) => {
                        for call in calls {
                            yield StreamEvent::ToolCall(call);
                        }
                        terminal_completed = true;
                    }
                    LineOutcome::Finish(fr) => {
                        finish_reason = Some(fr);
                        // Any recognized finish reason (stop / length / the Stop we
                        // emit alongside tool_calls) is a valid terminal signal, so
                        // a missing `[DONE]` marker must not be labelled incomplete.
                        terminal_completed = true;
                    }
                    LineOutcome::Done => {
                        yield StreamEvent::Done {
                            input_tokens,
                            output_tokens,
                            reasoning_tokens,
                            cached_input_tokens,
                            finish_reason: finish_reason
                                .unwrap_or(crate::providers::traits::FinishReason::Stop),
                        };
                        return;
                    }
                }
                }
            }

            if eof {
                break;
            }
        }

        // Upstream closed without a `[DONE]` marker. This is only actually
        // incomplete when NO valid terminal finish reason was received: a provider
        // that sent `finish_reason:"stop"` (or a length/tool-call signal) finished
        // cleanly, whether or not it emitted `[DONE]`. A silent EOF with no finish
        // reason is an interrupted stream → `Incomplete` (so the caller keeps the
        // partial but does not present it as a completed answer).
        let finish = if terminal_completed {
            finish_reason.unwrap_or(crate::providers::traits::FinishReason::Stop)
        } else {
            crate::providers::traits::FinishReason::Incomplete
        };
        yield StreamEvent::Done { input_tokens, output_tokens, reasoning_tokens, cached_input_tokens, finish_reason: finish };
    }
}

/// Extract the provider's reasoning (thinking) token count from a usage object,
/// covering the common OpenAI-compatible shapes:
///   * `usage.completion_tokens_details.reasoning_tokens` (OpenAI/DeepSeek style)
///   * `usage.reasoning_tokens` (flat variant)
///   * `usage.completion_tokens_details.reasoning` (alias)
///
/// Returns `None` when the provider does not separate reasoning tokens.
fn reasoning_tokens_from(payload: &serde_json::Value) -> Option<u64> {
    payload
        .pointer("/usage/completion_tokens_details/reasoning_tokens")
        .or_else(|| payload.pointer("/usage/reasoning_tokens"))
        .or_else(|| payload.pointer("/usage/completion_tokens_details/reasoning"))
        .and_then(|v| v.as_u64())
}

/// Extract the provider's cached prompt-token count from a usage object:
///   * `usage.prompt_tokens_details.cached_tokens` (OpenAI style)
///   * `usage.cached_tokens` (flat variant)
///   * `usage.prompt_cache_hit_tokens` (DeepSeek style)
///
/// This is a SUBSET of `prompt_tokens`, never an additional bucket.
fn cached_input_tokens_from(payload: &serde_json::Value) -> Option<u64> {
    payload
        .pointer("/usage/prompt_tokens_details/cached_tokens")
        .or_else(|| payload.pointer("/usage/cached_tokens"))
        .or_else(|| payload.pointer("/usage/prompt_cache_hit_tokens"))
        .and_then(|v| v.as_u64())
}

/// Title-case a provider key for a human label (`my-endpoint` → `My Endpoint`).
fn title_case(name: &str) -> String {
    name.split(['-', '_', ' '])
        .filter(|w| !w.is_empty())
        .map(|w| {
            let mut c = w.chars();
            match c.next() {
                Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// A single trailing tool-call being assembled from streamed fragments.
/// OpenAI streams each `tool_calls` entry piecewise: `id`, `function.name` and
/// `function.arguments` can each arrive over several `delta`s, keyed by `index`.
#[derive(Debug, Default)]
struct ToolCallAssembler {
    /// index -> in-progress call. Vec because indices are contiguous from 0.
    calls: Vec<InProgressCall>,
}

#[derive(Debug, Default)]
struct InProgressCall {
    id: String,
    name: String,
    arguments: String,
}

impl ToolCallAssembler {
    /// Absorb one `delta.tool_calls` fragment, accumulating it into the
    /// per-index call. Does NOT emit yet: OpenAI streams `id`+`name` first and
    /// `arguments` in follow-up fragments, and emitting too early truncates the
    /// arguments (which made tools fail with ✕). Calls are emitted via
    /// [`Self::finish_calls`] when the provider signals `finish_reason="tool_calls"`.
    fn absorb(&mut self, entry: &serde_json::Value) {
        let Some(index) = entry
            .get("index")
            .and_then(|v| v.as_u64())
            .map(|v| v as usize)
        else {
            return;
        };
        while self.calls.len() <= index {
            self.calls.push(InProgressCall::default());
        }
        let call = &mut self.calls[index];
        if let Some(id) = entry.get("id").and_then(|v| v.as_str()) {
            call.id.push_str(id);
        }
        if let Some(f) = entry.get("function") {
            if let Some(name) = f.get("name").and_then(|v| v.as_str()) {
                call.name.push_str(name);
            }
            if let Some(args) = f.get("arguments").and_then(|v| v.as_str()) {
                call.arguments.push_str(args);
            }
        }
    }

    /// Emit every fully-assembled call (has an id + name). Clears the assembler
    /// so a subsequent turn can reuse it. Callers invoke this when the choice's
    /// `finish_reason` is `"tool_calls"`, which is the only reliable signal that
    /// argument streaming is complete.
    fn finish_calls(&mut self) -> Vec<ProviderToolCall> {
        let mut out = Vec::new();
        for call in std::mem::take(&mut self.calls) {
            if !call.id.is_empty() && !call.name.is_empty() && call.id != "null" {
                out.push(ProviderToolCall {
                    id: call.id,
                    name: call.name,
                    arguments: call.arguments,
                });
            }
        }
        out
    }
}

/// What a single SSE `data:` line produced. A line may contain several output
/// fields at once (e.g. a reasoning tail AND the first answer token), so the
/// parser returns a batch of outcomes, not a single one.
#[derive(Debug, Default)]
struct LineOutcomes {
    events: Vec<LineOutcome>,
}

#[derive(Debug)]
enum LineOutcome {
    Delta(String),
    Thinking(String),
    /// One or more COMPLETE tool calls (emitted when `finish_reason` signals the
    /// argument streaming has finished).
    ToolCalls(Vec<ProviderToolCall>),
    /// The provider signalled a non-default finish reason (e.g. output limit).
    Finish(crate::providers::traits::FinishReason),
    Done,
}

impl LineOutcomes {
    fn push(&mut self, e: LineOutcome) {
        self.events.push(e);
    }
}

/// Parse one complete SSE `data:` line into a [`LineOutcomes`] batch. Pure and
/// testable. Handles `data:`/`data: `, `[DONE]`, reasoning `delta` ("thinking"),
/// final content `delta`s, and incoming function `tool_calls`.
///
/// Every recognized output field in a chunk is preserved: reasoning → `Thinking`,
/// content → `Delta`, tool-call fragments → assembled, and the finish reason is
/// surfaced. A single chunk carrying both a reasoning tail and the first answer
/// token therefore yields BOTH a Thinking and a Delta (in order), instead of
/// dropping the content (the original bug).
#[allow(clippy::question_mark)]
fn parse_data_line(
    line: &[u8],
    output_tokens: &mut Option<u64>,
    reasoning_tokens: &mut Option<u64>,
    cached_input_tokens: &mut Option<u64>,
    tools: &mut ToolCallAssembler,
) -> LineOutcomes {
    let mut out = LineOutcomes::default();
    if !line.starts_with(b"data:") {
        return out;
    }
    let data = trim_leading_spaces(&line[b"data:".len()..]);
    if data == b"[DONE]" {
        out.push(LineOutcome::Done);
        return out;
    }
    // A single line is complete UTF-8; parse the chunk JSON.
    let Ok(parsed) = serde_json::from_slice::<serde_json::Value>(data) else {
        return out;
    };
    if let Some(u) = parsed
        .pointer("/usage/completion_tokens")
        .and_then(|v| v.as_u64())
    {
        *output_tokens = Some(u);
    }
    if let Some(r) = reasoning_tokens_from(&parsed) {
        *reasoning_tokens = Some(r);
    }
    if let Some(c) = cached_input_tokens_from(&parsed) {
        *cached_input_tokens = Some(c);
    }

    let delta = parsed
        .get("choices")
        .and_then(|c| c.get(0))
        .and_then(|c| c.get("delta"));
    // Reasoning content → Thinking event (kept strictly separate from the answer
    // channel). Does NOT early-return: sibling content/tool-calls are still parsed.
    if let Some(t) = delta.and_then(|d| {
        d.get("reasoning_content")
            .or_else(|| d.get("reasoning"))
            .and_then(|v| v.as_str())
    }) {
        if !t.is_empty() {
            out.push(LineOutcome::Thinking(t.to_string()));
        }
    }
    // Streaming tool calls: accumulate argument fragments; emit only when the
    // provider signals the call(s) are complete via `finish_reason="tool_calls"`.
    // Emitting earlier (e.g. right after id+name) truncates the arguments.
    if let Some(tc) = delta
        .and_then(|d| d.get("tool_calls"))
        .and_then(|v| v.as_array())
    {
        for entry in tc {
            tools.absorb(entry);
        }
    }
    // Normal answer content → Delta event (never dropped because reasoning was
    // present in the same chunk).
    if let Some(text) = delta
        .and_then(|d| d.get("content"))
        .and_then(|v| v.as_str())
    {
        if !text.is_empty() {
            out.push(LineOutcome::Delta(text.to_string()));
        }
    }
    let choice = parsed.get("choices").and_then(|c| c.get(0));
    let finish_reason = choice
        .and_then(|c| c.get("finish_reason"))
        .and_then(|v| v.as_str());
    if finish_reason == Some("tool_calls") {
        let calls = tools.finish_calls();
        if !calls.is_empty() {
            out.push(LineOutcome::ToolCalls(calls));
        }
        out.push(LineOutcome::Finish(
            crate::providers::traits::FinishReason::Stop,
        ));
    } else if finish_reason == Some("stop") {
        // Some providers signal `stop` after streaming tool-call fragments instead
        // of `tool_calls`. If we have fully-assembled, valid calls, emit them rather
        // than discarding them (which would otherwise make an execution turn look
        // like a clean text-only completion). `finish_calls` filters to only
        // complete (id + name) calls and drops the incomplete remainder. The
        // terminal `stop` Finish is recorded by the block below.
        let calls = tools.finish_calls();
        if !calls.is_empty() {
            out.push(LineOutcome::ToolCalls(calls));
        }
    }
    // `finish_reason=length` means the model hit its output-token cap: the answer
    // is truncated. Surface it so the caller can mark the response incomplete and
    // offer Continue, rather than treating a partial sentence as a finished reply.
    if finish_reason == Some("length") {
        out.push(LineOutcome::Finish(
            crate::providers::traits::FinishReason::Length,
        ));
    }
    // A clean `stop` finish reason is a valid terminal even if the `[DONE]` marker
    // is missing or the socket closes right after — signal it so EOF is not
    // mislabelled as incomplete.
    if finish_reason == Some("stop") {
        out.push(LineOutcome::Finish(
            crate::providers::traits::FinishReason::Stop,
        ));
    }
    out
}

/// Find the byte index just past the first `\n` in `buf`, or `None` if there is
/// no newline yet (i.e. the line is incomplete).
fn find_line_end(buf: &[u8]) -> Option<usize> {
    buf.iter().position(|&b| b == b'\n').map(|i| i + 1)
}

/// Strip leading spaces after `data:` (`data: ` vs `data:`) per the SSE spec.
fn trim_leading_spaces(mut s: &[u8]) -> &[u8] {
    while s.first() == Some(&b' ') {
        s = &s[1..];
    }
    s
}

/// Build a safe error message from an upstream HTTP status and body, without
/// echoing the API key or other credentials. Recognizes Retry-After.
impl OpenAiCompatProvider {
    fn http_error_with_retry(
        &self,
        status: StatusCode,
        body: &str,
        retry_after: Option<&str>,
    ) -> anyhow::Error {
        let label = self.meta.label.clone();
        let reason = match status {
            StatusCode::UNAUTHORIZED => format!("{label} rejected the API key (401)"),
            StatusCode::PAYLOAD_TOO_LARGE => format!("{label} request too large (413)"),
            StatusCode::TOO_MANY_REQUESTS => rate_limit_message(retry_after, &label),
            StatusCode::SERVICE_UNAVAILABLE => service_unavailable_message(retry_after, &label),
            _ => {
                let hint = sanitize_body(body);
                match hint {
                    Some(h) => format!("{label} upstream error ({}): {h}", status.as_u16()),
                    None => format!("{label} upstream error ({}): no detail", status.as_u16()),
                }
            }
        };
        anyhow::anyhow!(reason)
    }

    fn http_error(&self, status: StatusCode, body: &str) -> anyhow::Error {
        self.http_error_with_retry(status, body, None)
    }
}

fn rate_limit_message(retry_after: Option<&str>, label: &str) -> String {
    match retry_after {
        Some(s) => format!("{label} rate limited (429); retry after {s}s"),
        None => format!("{label} rate limited (429); try again shortly"),
    }
}

fn service_unavailable_message(retry_after: Option<&str>, label: &str) -> String {
    match retry_after {
        Some(s) => format!("{label} temporarily unavailable (503); retry after {s}s"),
        None => format!("{label} temporarily unavailable (503)"),
    }
}

/// Strip anything that could look like a credential from an upstream error body.
/// We never forward the raw upstream body wholesale; we only keep a short,
/// trimmed excerpt if it looks like plain prose.
fn sanitize_body(body: &str) -> Option<String> {
    let trimmed = body.trim().trim_end_matches('\n');
    if trimmed.is_empty()
        || trimmed.len() > 200
        || trimmed.contains("Bearer")
        || trimmed.contains("api_key")
    {
        return None;
    }
    Some(trimmed.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Shortcut: parse a line and return its flat list of non-None outcomes.
    /// (Reasoning tokens are captured into `out_tok`'s sibling slot internally;
    /// tests that need them call `parse_data_line` directly.)
    fn parse(
        line: &[u8],
        out_tok: &mut Option<u64>,
        asm: &mut ToolCallAssembler,
    ) -> Vec<LineOutcome> {
        let mut reasoning = None;
        parse_data_line(line, out_tok, &mut reasoning, asm).events
    }

    #[test]
    fn parse_data_line_extracts_delta_and_done() {
        let mut tokens = None;
        let mut asm = ToolCallAssembler::default();
        let mut ev = parse(
            br#"data: {"choices":[{"delta":{"content":"Hel"}}]}"#,
            &mut tokens,
            &mut asm,
        );
        assert_eq!(ev.len(), 1);
        assert!(matches!(ev.remove(0), LineOutcome::Delta(ref d) if d == "Hel"));
        // A second line continues the accumulator; content preserved across lines.
        let mut ev = parse(
            br#"data: {"choices":[{"delta":{"content":"lo"}}]}"#,
            &mut tokens,
            &mut asm,
        );
        assert!(matches!(ev.remove(0), LineOutcome::Delta(ref d) if d == "lo"));
        // [DONE] is terminal.
        let mut ev = parse(b"data: [DONE]", &mut tokens, &mut asm);
        assert!(matches!(ev.remove(0), LineOutcome::Done));
        // Non-data or empty-delta lines produce no events.
        assert!(parse(b"event: delta", &mut tokens, &mut asm).is_empty());
        assert!(parse(
            br#"data: {"choices":[{"delta":{}}]}"#,
            &mut tokens,
            &mut asm
        )
        .is_empty());
    }

    #[test]
    fn parse_data_line_captures_length_finish_reason() {
        let mut tokens = None;
        let mut asm = ToolCallAssembler::default();
        // finish_reason=length → the response is truncated (content still kept).
        let ev = parse(
            br#"data: {"choices":[{"delta":{"content":"partial,"},"finish_reason":"length"}]}"#,
            &mut tokens,
            &mut asm,
        );
        assert!(matches!(
            ev.iter().find(|e| matches!(e, LineOutcome::Finish(_))),
            Some(LineOutcome::Finish(
                crate::providers::traits::FinishReason::Length
            ))
        ));
        assert!(ev.iter().any(|e| matches!(e, LineOutcome::Delta(_))));
    }

    #[test]
    fn parse_data_line_handles_space_and_crlf_forms() {
        let mut tokens = None;
        let mut asm = ToolCallAssembler::default();
        // "data:" with an explicit single space after.
        let mut ev = parse(
            br#"data: {"choices":[{"delta":{"content":"hi"}}]}"#,
            &mut tokens,
            &mut asm,
        );
        assert!(matches!(ev.remove(0), LineOutcome::Delta(ref d) if d == "hi"));
        // Leading whitespace-only chunk (a comment/blank line) is ignored.
        assert!(parse(b"", &mut tokens, &mut asm).is_empty());
        assert!(parse(b" :ping", &mut tokens, &mut asm).is_empty());
    }

    #[test]
    fn parse_data_line_combined_reasoning_and_content_preserves_both() {
        let mut tokens = None;
        let mut asm = ToolCallAssembler::default();
        // THE bug: a chunk carrying both reasoning and content previously returned
        // only the reasoning and DROPPED the content. It must now yield both, in
        // order (reasoning first, then the answer token).
        let ev = parse(
            br#"data: {"choices":[{"delta":{"reasoning_content":"thinking...","content":"Answer"}}]}"#,
            &mut tokens,
            &mut asm,
        );
        assert_eq!(
            ev.len(),
            2,
            "both reasoning and content must be preserved: {ev:?}"
        );
        assert!(matches!(&ev[0], LineOutcome::Thinking(t) if t == "thinking..."));
        assert!(matches!(&ev[1], LineOutcome::Delta(d) if d == "Answer"));

        // The `reasoning` alias behaves the same.
        let ev = parse(
            br#"data: {"choices":[{"delta":{"reasoning":"r","content":"A"}}]}"#,
            &mut tokens,
            &mut asm,
        );
        assert_eq!(ev.len(), 2);
        assert!(matches!(&ev[0], LineOutcome::Thinking(t) if t == "r"));
        assert!(matches!(&ev[1], LineOutcome::Delta(d) if d == "A"));
    }

    #[test]
    fn parse_data_line_reasoning_only_and_content_only() {
        let mut tokens = None;
        let mut asm = ToolCallAssembler::default();
        // reasoning-only → exactly one Thinking.
        let mut ev = parse(
            br#"data: {"choices":[{"delta":{"reasoning_content":"Hmm"}}]}"#,
            &mut tokens,
            &mut asm,
        );
        assert_eq!(ev.len(), 1);
        assert!(matches!(ev.remove(0), LineOutcome::Thinking(t) if t == "Hmm"));
        // content-only → exactly one Delta.
        let mut ev = parse(
            br#"data: {"choices":[{"delta":{"content":"Answer"}}]}"#,
            &mut tokens,
            &mut asm,
        );
        assert_eq!(ev.len(), 1);
        assert!(matches!(ev.remove(0), LineOutcome::Delta(d) if d == "Answer"));
    }

    #[test]
    fn parse_data_line_channel_transition_across_chunks_preserves_first_token() {
        let mut tokens = None;
        let mut asm = ToolCallAssembler::default();
        // Reasoning channel fully, then the boundary chunk that carries the last
        // reasoning token + the FIRST answer token, then more answer.
        let ev = parse(
            br#"data: {"choices":[{"delta":{"reasoning_content":"Let me think"}}]}"#,
            &mut tokens,
            &mut asm,
        );
        assert_eq!(ev.len(), 1);
        let ev = parse(
            br#"data: {"choices":[{"delta":{"reasoning_content":"","content":"The"}}]}"#,
            &mut tokens,
            &mut asm,
        );
        // empty reasoning + content → just the Delta.
        assert_eq!(ev.len(), 1);
        assert!(matches!(&ev[0], LineOutcome::Delta(d) if d == "The"));
        let mut ev = parse(
            br#"data: {"choices":[{"delta":{"content":" answer"}}]}"#,
            &mut tokens,
            &mut asm,
        );
        assert!(matches!(ev.remove(0), LineOutcome::Delta(d) if d == " answer"));
    }

    #[test]
    fn parse_data_line_assembles_tool_calls_fragments_then_emits() {
        let mut tokens = None;
        let mut asm = ToolCallAssembler::default();

        // A call streams id + name + PARTIAL arguments in one fragment, then more
        // arguments in a second fragment for the SAME index, then the provider
        // signals finish_reason="tool_calls". Arguments must be fully assembled,
        // not truncated (this was the bug that caused tools to fail with ✕).
        parse(
            br#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"weather","arguments":"{\"city\":"}}]}}]}"#,
            &mut tokens,
            &mut asm,
        );
        parse(
            br#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"Reading, PA\"}"}}]}}]}"#,
            &mut tokens,
            &mut asm,
        );

        // No finish_reason yet → no emission, but fragments are held.
        assert!(parse(
            br#"data: {"choices":[{"delta":{}}]}"#,
            &mut tokens,
            &mut asm
        )
        .is_empty());

        // Now the provider signals the tool call is complete.
        let ev = parse(
            br#"data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}"#,
            &mut tokens,
            &mut asm,
        );
        let mut calls: Vec<ProviderToolCall> = Vec::new();
        for e in ev {
            if let LineOutcome::ToolCalls(c) = e {
                calls = c;
                break;
            }
        }
        assert_eq!(calls.len(), 1, "one fully-assembled call expected");
        assert_eq!(calls[0].id, "call_1");
        assert_eq!(calls[0].name, "weather");
        assert_eq!(calls[0].arguments, "{\"city\":\"Reading, PA\"}");

        // A second independent call in a fresh stream.
        let mut asm2 = ToolCallAssembler::default();
        parse(
            br#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_2","function":{"name":"date_time","arguments":"{}"}}]}}]}"#,
            &mut tokens,
            &mut asm2,
        );
        let ev2 = parse(
            br#"data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}"#,
            &mut tokens,
            &mut asm2,
        );
        let mut found = false;
        for e in ev2 {
            if let LineOutcome::ToolCalls(c) = e {
                assert_eq!(c[0].name, "date_time");
                found = true;
            }
        }
        assert!(found, "call_2 must be emitted");
    }

    #[test]
    fn tool_calls_emitted_when_finish_reason_is_stop_not_tool_calls() {
        // Some providers signal `stop` (not `tool_calls`) after streaming tool-call
        // fragments. The assembled call must NOT be discarded — discarding it would
        // turn an execution turn into a clean text-only completion (a false
        // completion). Malformed/incomplete calls are still dropped.
        let mut tokens = None;
        let mut asm = ToolCallAssembler::default();
        // Assemble a valid call across two fragments, then finish with `stop`.
        parse(
            br#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","function":{"name":"update_task","arguments":"{\"plan_id\":\"p1\",\"task_id\":\"t1\",\"to\":\"in_progress\"}"}}]}}]}"#,
            &mut tokens,
            &mut asm,
        );
        let ev = parse(
            br#"data: {"choices":[{"delta":{},"finish_reason":"stop"}]}"#,
            &mut tokens,
            &mut asm,
        );
        let mut calls: Vec<ProviderToolCall> = Vec::new();
        for e in &ev {
            if let LineOutcome::ToolCalls(c) = e {
                calls = c.clone();
                break;
            }
        }
        assert_eq!(
            calls.len(),
            1,
            "assembled call must survive a `stop` finish: {ev:?}"
        );
        assert_eq!(calls[0].id, "call_a");
        assert_eq!(calls[0].name, "update_task");
        assert!(calls[0].arguments.contains("\"in_progress\""));
    }

    #[test]
    fn incomplete_tool_call_is_dropped_on_stop_finish() {
        // A call that never got a name is incomplete/partial → must NOT be emitted
        // (avoids executing a malformed call).
        let mut tokens = None;
        let mut asm = ToolCallAssembler::default();
        parse(
            br#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_b"}]}}]}"#,
            &mut tokens,
            &mut asm,
        );
        let ev = parse(
            br#"data: {"choices":[{"delta":{},"finish_reason":"stop"}]}"#,
            &mut tokens,
            &mut asm,
        );
        assert!(
            ev.iter().all(|e| !matches!(e, LineOutcome::ToolCalls(_))),
            "partial call must be dropped: {ev:?}"
        );
    }

    #[test]
    fn tool_calls_are_not_dropped_when_other_delta_fields_coexist() {
        let mut tokens = None;
        let mut asm = ToolCallAssembler::default();
        // A chunk with reasoning + content AND a tool-call fragment must preserve
        // all three: the reason is that reasoning no longer short-circuits.
        let ev = parse(
            br#"data: {"choices":[{"delta":{"reasoning_content":"hmm","content":"ok","tool_calls":[{"index":0,"id":"c1","function":{"name":"weather","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}"#,
            &mut tokens,
            &mut asm,
        );
        assert!(
            ev.iter().any(|e| matches!(e, LineOutcome::Thinking(_))),
            "reasoning preserved: {ev:?}"
        );
        assert!(
            ev.iter().any(|e| matches!(e, LineOutcome::Delta(_))),
            "content preserved: {ev:?}"
        );
        assert!(
            ev.iter().any(|e| matches!(e, LineOutcome::ToolCalls(_))),
            "tool call preserved: {ev:?}"
        );
    }

    #[test]
    fn find_line_end_detects_newline_boundaries() {
        // "data: hi" (8) + "\n" → line end at 9.
        assert_eq!(find_line_end(b"data: hi\nmore"), Some(9));
        assert_eq!(find_line_end(b"data: hi"), None); // partial line, no newline yet
                                                      // CRLF: the \n is the line terminator.
        assert_eq!(find_line_end(b"data: hi\r\nmore"), Some(10));
    }

    #[test]
    fn http_errors_never_include_api_key() {
        // Even if an upstream echoes something, we must not forward a key.
        let p = OpenAiCompatProvider::logfare(
            "sk-secret".into(),
            "https://x/v1".into(),
            "logfare/auto".into(),
        );
        let err = p.http_error(StatusCode::BAD_REQUEST, "bad request, api_key=SOMEKEY");
        assert!(!err.to_string().contains("SOMEKEY"));
        assert!(!err.to_string().contains("sk-secret"));
    }
}

// -----------------------------------------------------------------------------
// Mock HTTP tests: spin up an in-process axum server that speaks
// OpenAI-compatible SSE and drive `LogfareProvider` against it.
// -----------------------------------------------------------------------------
#[cfg(test)]
mod http_tests {
    use super::*;
    use axum::response::sse::{Event, KeepAlive, Sse};
    use axum::routing::post;
    use axum::{Json, Router};
    use futures::stream::{self};
    use std::time::Duration;

    /// Build a running axum server on an ephemeral port. Returns its base URL.
    async fn start_server(app: Router) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        format!("http://{addr}")
    }

    fn provider(base: &str) -> OpenAiCompatProvider {
        OpenAiCompatProvider::logfare(
            "sk-owner-secret".to_string(),
            base.to_string(),
            "logfare/auto".to_string(),
        )
    }

    fn sample_request() -> ChatRequest {
        ChatRequest {
            model: "logfare/auto".into(),
            max_output_tokens: None,
            think_more: false,
            reasoning_effort: None,
            tools: None,
            messages: vec![ChatMessage::new(ChatRole::User, "Hello")],
        }
    }

    #[tokio::test]
    async fn streams_openai_sse_deltas() {
        // Mock: returns three deltas then [DONE].
        let event_stream = stream::iter(vec![
            Ok::<_, std::convert::Infallible>(
                Event::default().data(r#"{"choices":[{"delta":{"content":"Hel"}}]}"#),
            ),
            Ok(Event::default().data(
                r#"{"choices":[{"delta":{"content":"lo"}}],"usage":{"completion_tokens":2}}"#,
            )),
            Ok(Event::default().data("[DONE]")),
        ]);
        let app = Router::new().route(
            "/chat/completions",
            post(|body: Json<serde_json::Value>| async move {
                assert_eq!(body.0["stream"], true);
                Sse::new(event_stream).keep_alive(KeepAlive::default())
            }),
        );
        let base = start_server(app).await;

        let p = provider(&base);
        let req = sample_request();
        let stream = p
            .stream(req, tokio::sync::watch::channel(false).1)
            .await
            .unwrap();
        futures::pin_mut!(stream);
        let mut out = String::new();
        let mut done = false;
        while let Some(ev) = stream.next().await {
            match ev.unwrap() {
                StreamEvent::Delta(t) => out.push_str(&t),
                StreamEvent::Thinking(t) => out.push_str(&t),
                StreamEvent::ToolCall(_) => {}
                StreamEvent::Done { .. } => done = true,
            }
        }
        assert_eq!(out, "Hello");
        assert!(done, "expected a final Done event");
    }

    #[tokio::test]
    async fn reasoning_content_boundary_does_not_drop_the_first_answer_token() {
        // Regression for the confirmed bug: a chunk carrying BOTH a reasoning tail
        // and the first answer token used to return only the Thinking and silently
        // drop the answer. The reasoning channel and the answer channel must stay
        // separate AND both reach the downstream stream, in order.
        let event_stream = stream::iter(vec![
            Ok::<_, std::convert::Infallible>(
                Event::default()
                    .data(r#"{"choices":[{"delta":{"reasoning_content":"thinking"}}]}"#),
            ),
            Ok(Event::default()
                .data(r#"{"choices":[{"delta":{"reasoning_content":"","content":"The"}}]}"#)),
            Ok(Event::default().data(r#"{"choices":[{"delta":{"content":" answer is 42."}}]}"#)),
            Ok(Event::default().data("[DONE]")),
        ]);
        let app = Router::new().route(
            "/chat/completions",
            post(|_body: Json<serde_json::Value>| async move {
                Sse::new(event_stream).keep_alive(KeepAlive::default())
            }),
        );
        let base = start_server(app).await;
        let p = provider(&base);
        let stream = p
            .stream(sample_request(), tokio::sync::watch::channel(false).1)
            .await
            .unwrap();
        futures::pin_mut!(stream);
        let mut answer = String::new();
        let mut thinking = String::new();
        let mut done = false;
        while let Some(ev) = stream.next().await {
            match ev.unwrap() {
                StreamEvent::Delta(t) => answer.push_str(&t),
                StreamEvent::Thinking(t) => thinking.push_str(&t),
                StreamEvent::ToolCall(_) => {}
                StreamEvent::Done { .. } => done = true,
            }
        }
        assert_eq!(thinking, "thinking", "reasoning channel intact");
        assert_eq!(
            answer, "The answer is 42.",
            "the FIRST answer token must not be dropped"
        );
        assert!(done, "expected a final Done event");
        // The fields stay strictly separated.
        assert!(
            !answer.contains("thinking"),
            "reasoning must not leak into the answer"
        );
    }

    #[tokio::test]
    async fn complete_parses_non_streaming_json() {
        let app = Router::new().route(
            "/chat/completions",
            post(|body: Json<serde_json::Value>| async move {
                assert_eq!(body.0["stream"], false);
                Json(serde_json::json!({
                    "choices": [{ "message": { "content": "Hi there" } }],
                    "usage": { "prompt_tokens": 5, "completion_tokens": 2 }
                }))
            }),
        );
        let base = start_server(app).await;
        let p = provider(&base);
        let c = p.complete(sample_request()).await.unwrap();
        assert_eq!(c.content, "Hi there");
        assert_eq!(c.input_tokens, Some(5));
        assert_eq!(c.output_tokens, Some(2));
    }

    /// Serve raw OpenAI SSE bytes as the response body (no `Sse` wrapper, so we
    /// control exact network chunk boundaries).
    fn raw_sse_app(chunks: Vec<Vec<u8>>) -> Router {
        use axum::body::Body;
        Router::new().route(
            "/chat/completions",
            post(move || {
                let chunks = chunks.clone();
                async move {
                    let body = Body::from_stream(futures::stream::iter(
                        chunks.into_iter().map(Ok::<_, std::convert::Infallible>),
                    ));
                    ([("content-type", "text/event-stream")], body)
                }
            }),
        )
    }

    fn delta_json(text: &str) -> String {
        format!(r#"data: {{"choices":[{{"delta":{{"content":{text:?}}}}}]}}"#) + "\n"
    }

    /// Consume the provider stream, appending deltas to `out`; returns whether a
    /// final Done was seen.
    async fn collect_stream(
        stream: impl futures::Stream<Item = anyhow::Result<StreamEvent>>,
        out: &mut String,
    ) -> bool {
        futures::pin_mut!(stream);
        let mut done = false;
        while let Some(ev) = stream.next().await {
            match ev.unwrap() {
                StreamEvent::Delta(t) | StreamEvent::Thinking(t) => out.push_str(&t),
                StreamEvent::ToolCall(_) => {}
                StreamEvent::Done { .. } => done = true,
            }
        }
        done
    }

    #[tokio::test]
    async fn incremental_streams_preserve_initial_and_all_content() {
        // Split the very first SSE event across two network chunks; the first
        // bytes are content we must never drop.
        let full1 = delta_json("Hel");
        let split_at = full1.len() - 5;
        let (head, tail) = full1.split_at(split_at);
        let base = start_server(raw_sse_app(vec![
            head.as_bytes().to_vec(),
            format!("{tail}\n\n").into_bytes(),
            delta_json("lo").into_bytes(),
            b"\n".to_vec(), // partial line: one component of the [DONE] frame
            b"data: [DO".to_vec(),
            b"NE]\n\n".to_vec(), // [DONE] split across chunks
        ]))
        .await;
        let p = provider(&base);
        let stream = p
            .stream(sample_request(), tokio::sync::watch::channel(false).1)
            .await
            .unwrap();
        let mut out = String::new();
        let done = collect_stream(stream, &mut out).await;
        assert_eq!(
            out, "Hello",
            "initial token and later tokens must all be preserved in order"
        );
        assert!(done, "expected a final Done event");
    }

    #[tokio::test]
    async fn multiple_events_in_one_chunk_are_all_processed() {
        let chunk = format!(
            "{}{}{}data: [DONE]\n\n",
            delta_json("A"),
            delta_json("B"),
            delta_json("C"),
        );
        let base = start_server(raw_sse_app(vec![chunk.into_bytes()])).await;
        let p = provider(&base);
        let stream = p
            .stream(sample_request(), tokio::sync::watch::channel(false).1)
            .await
            .unwrap();
        let mut out = String::new();
        let done = collect_stream(stream, &mut out).await;
        assert_eq!(out, "ABC");
        assert!(done);
    }

    #[tokio::test]
    async fn split_utf8_is_preserved() {
        // A multi-byte UTF-8 char ("✓", 3 bytes) split across two network chunks.
        let bytes = format!("{}\n\n", delta_json("ok ✓")).into_bytes();
        // Locate the first byte of "✓" (0xE2 0x9C 0x93) and split inside it.
        let v = b"\xE2\x9C\x93";
        let pos = bytes
            .windows(v.len())
            .position(|w| w == v)
            .expect("expected the checkmark bytes");
        let seg1 = bytes[..pos + 1].to_vec();
        let seg2 = bytes[pos + 1..].to_vec();
        let base = start_server(raw_sse_app(vec![seg1, seg2, b"data: [DONE]\n\n".to_vec()])).await;
        let p = provider(&base);
        let stream = p
            .stream(sample_request(), tokio::sync::watch::channel(false).1)
            .await
            .unwrap();
        let mut out = String::new();
        collect_stream(stream, &mut out).await;
        assert!(out.contains('✓'), "split UTF-8 must survive: {out:?}");
    }

    #[tokio::test]
    async fn empty_response_still_emits_done_and_no_crash() {
        let base = start_server(raw_sse_app(vec![])).await;
        let p = provider(&base);
        let stream = p
            .stream(sample_request(), tokio::sync::watch::channel(false).1)
            .await
            .unwrap();
        let mut out = String::new();
        let done = collect_stream(stream, &mut out).await;
        assert!(done, "an empty upstream must still yield a terminal Done");
        assert!(out.is_empty());
    }

    #[tokio::test]
    async fn initial_delay_does_not_hold_incremental_delivery() {
        use axum::body::Body;
        let app = Router::new().route(
            "/chat/completions",
            post(|| async move {
                let chunks = vec![
                    delta_json("first").into_bytes(),
                    delta_json("second").into_bytes(),
                    b"data: [DONE]\n\n".to_vec(),
                ];
                // Delay each chunk 120ms to simulate a dribbling upstream.
                let delayed = futures::stream::unfold((0, chunks), |(i, mut c)| async move {
                    if i >= c.len() {
                        return None;
                    }
                    tokio::time::sleep(Duration::from_millis(120)).await;
                    Some((Ok::<_, std::convert::Infallible>(c.remove(0)), (i + 1, c)))
                });
                let body = Body::from_stream(delayed);
                ([("content-type", "text/event-stream")], body)
            }),
        );
        let base = start_server(app).await;
        let p = provider(&base);
        let stream = p
            .stream(sample_request(), tokio::sync::watch::channel(false).1)
            .await
            .unwrap();
        futures::pin_mut!(stream);
        // Progressive delivery: we must observe "first" without waiting for the
        // whole stream to finish.
        let first = tokio::time::timeout(Duration::from_secs(2), stream.next())
            .await
            .expect("first delta should arrive without waiting for completion")
            .unwrap()
            .unwrap();
        assert!(matches!(first, StreamEvent::Delta(ref t) if t == "first"));
    }

    #[tokio::test]
    async fn provider_error_surfaces_instead_of_streaming() {
        let app = Router::new().route(
            "/chat/completions",
            post(|_: Json<serde_json::Value>| async move {
                (
                    axum::http::StatusCode::INTERNAL_SERVER_ERROR,
                    "provider blew up",
                )
            }),
        );
        let base = start_server(app).await;
        let p = provider(&base);
        let err = p
            .stream(sample_request(), tokio::sync::watch::channel(false).1)
            .await
            .err()
            .expect("provider 500 should error");
        assert!(err.to_string().to_lowercase().contains("500"));
    }

    #[tokio::test]
    async fn responds_to_cancellation() {
        // A mock that would stream many frames if it were ever consumed.
        let app = Router::new().route(
            "/chat/completions",
            post(|| async move {
                let frames = stream::iter(
                    (0..1000)
                        .map(|_| Ok::<_, std::convert::Infallible>(Event::default().data("x"))),
                );
                Sse::new(frames).keep_alive(KeepAlive::default())
            }),
        );
        let base = start_server(app).await;
        let p = provider(&base);

        // Cancel BEFORE starting to stream: the provider must not read the
        // upstream body and must emit a final Done promptly.
        let (tx, rx) = tokio::sync::watch::channel(false);
        tx.send(true).unwrap();

        let stream = p.stream(sample_request(), rx).await.unwrap();
        futures::pin_mut!(stream);

        let deadline = tokio::time::sleep(Duration::from_secs(2));
        tokio::pin!(deadline);
        let mut got_done = false;
        loop {
            tokio::select! {
                _ = &mut deadline => { assert!(got_done, "stream did not stop after cancellation"); break; }
                ev = stream.next() => {
                    match ev {
                        Some(Ok(StreamEvent::Delta(_))) | Some(Ok(StreamEvent::Thinking(_))) | Some(Ok(StreamEvent::ToolCall(_))) => { /* unexpected: cancelled before reading */ }
                        Some(Ok(StreamEvent::Done { .. })) => { got_done = true; break; }
                        Some(Err(_)) => break,
                        None => break,
                    }
                }
            }
        }
        assert!(got_done, "expected a Done event after cancellation");
    }

    #[tokio::test]
    async fn http_429_respects_retry_after_and_never_leaks_key() {
        let app = Router::new().route(
            "/chat/completions",
            post(|_: Json<serde_json::Value>| async move {
                (
                    axum::http::StatusCode::TOO_MANY_REQUESTS,
                    [("retry-after", "7")],
                    "rate limited for owner",
                )
            }),
        );
        let base = start_server(app).await;
        let p = provider(&base);
        let err = p
            .stream(sample_request(), tokio::sync::watch::channel(false).1)
            .await
            .err()
            .expect("stream should fail on 429");
        let msg = err.to_string().to_lowercase();
        assert!(msg.contains("429"), "message should mention 429: {msg}");
        assert!(
            msg.contains("retry after 7"),
            "should surface Retry-After: {msg}"
        );
        assert!(
            !msg.contains("sk-owner-secret"),
            "must never leak the API key"
        );
    }

    #[tokio::test]
    async fn stream_ends_on_http_503() {
        let app = Router::new().route(
            "/chat/completions",
            post(|_: Json<serde_json::Value>| async move {
                (
                    axum::http::StatusCode::SERVICE_UNAVAILABLE,
                    [("retry-after", "2")],
                    "temporarily down",
                )
            }),
        );
        let base = start_server(app).await;
        let p = provider(&base);
        let err = p
            .stream(sample_request(), tokio::sync::watch::channel(false).1)
            .await
            .err()
            .expect("stream should fail on 503");
        assert!(err.to_string().to_lowercase().contains("503"));
    }

    #[tokio::test]
    async fn retries_429_then_succeeds() {
        // A transient rate-limit (429) should be retried with backoff; when the
        // provider then accepts, the request succeeds instead of erroring.
        use axum::response::IntoResponse;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc as StdArc;
        let attempts = StdArc::new(AtomicUsize::new(0));
        let attempts2 = attempts.clone();
        let app = Router::new().route(
            "/chat/completions",
            post(move |_body: Json<serde_json::Value>| {
                let n = attempts2.clone();
                async move {
                    let call = n.fetch_add(1, Ordering::SeqCst);
                    if call == 0 {
                        (
                            axum::http::StatusCode::TOO_MANY_REQUESTS,
                            [("retry-after", "1")],
                            "slow down",
                        )
                            .into_response()
                    } else {
                        Json(serde_json::json!({
                            "choices": [{ "message": { "content": "ok" } }]
                        }))
                        .into_response()
                    }
                }
            }),
        );
        let base = start_server(app).await;
        let p = provider(&base);
        let c = match p.complete(sample_request()).await {
            Ok(c) => c,
            Err(e) => panic!(
                "retry should succeed, got: {e:?}; attempts={}",
                attempts.load(Ordering::SeqCst)
            ),
        };
        assert_eq!(c.content, "ok");
        assert!(attempts.load(Ordering::SeqCst) >= 2, "must have retried");
    }

    #[tokio::test]
    async fn gives_up_after_three_transient_failures() {
        // A provider that keeps returning 429 must be retried exactly 3 times, then
        // surface the error (bounded, not infinite).
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc as StdArc;
        let hits = StdArc::new(AtomicUsize::new(0));
        let hits2 = hits.clone();
        let app = Router::new().route(
            "/chat/completions",
            post(move |_body: Json<serde_json::Value>| {
                let n = hits2.clone();
                async move {
                    n.fetch_add(1, Ordering::SeqCst);
                    (
                        axum::http::StatusCode::TOO_MANY_REQUESTS,
                        [("retry-after", "1")],
                        "still rate limited",
                    )
                }
            }),
        );
        let base = start_server(app).await;
        let p = provider(&base);
        let err = p
            .stream(sample_request(), tokio::sync::watch::channel(false).1)
            .await
            .err()
            .expect("must fail after 3 attempts");
        assert!(err.to_string().to_lowercase().contains("429"));
        assert_eq!(hits.load(Ordering::SeqCst), 3, "must stop after 3 attempts");
    }

    // ------------------------------------------------------------------
    // Effort + thinking-mode payload contract: what Sing AI ACTUALLY sends
    // to the provider, inspected from the outbound JSON body.
    // ------------------------------------------------------------------

    /// Capture the exact JSON body a streaming POST would carry, by mocking the
    /// provider endpoint and grabbing the request body server-side.
    async fn captured_body(effort: Option<&str>, think_more: bool) -> serde_json::Value {
        use std::sync::Arc as StdArc;
        use std::sync::Mutex as StdMutex;
        let captured: StdArc<StdMutex<Option<serde_json::Value>>> =
            StdArc::new(StdMutex::new(None));
        let slot = captured.clone();
        let app = Router::new().route(
            "/chat/completions",
            post(move |body: Json<serde_json::Value>| {
                *slot.lock().unwrap() = Some(body.0);
                async move {
                    Json(serde_json::json!({
                        "choices": [{ "message": { "content": "ok" },
                                      "finish_reason": "stop" }],
                        "usage": { "prompt_tokens": 3, "completion_tokens": 5 }
                    }))
                }
            }),
        );
        let base = start_server(app).await;
        let p = provider(&base);
        let mut req = sample_request();
        req.reasoning_effort = effort.map(String::from);
        req.think_more = think_more;
        // Non-streaming path shares `body()`; assert through it.
        p.complete(req).await.expect("complete must succeed");
        let body = captured.lock().unwrap().clone().expect("body captured");
        body
    }

    #[tokio::test]
    async fn high_effort_sends_reasoning_effort_high() {
        let body = captured_body(Some("high"), false).await;
        assert_eq!(
            body["reasoning_effort"], "high",
            "outbound body must carry reasoning_effort=high"
        );
        // Thinking mode is intentionally left to the provider default (verified
        // live: reasoning is active by default on the configured DeepSeek relay
        // whenever an effort is set); no `thinking` field is sent.
        assert!(
            body.get("thinking").is_none(),
            "no explicit thinking field must be sent"
        );
    }

    #[tokio::test]
    async fn every_effort_level_reaches_the_provider_body() {
        for (level, expect) in [
            ("low", "low"),
            ("medium", "medium"),
            ("high", "high"),
            ("ultra", "high"), // ultra maps to provider "high"; extra passes live in the generator
        ] {
            let body = captured_body(Some(level), false).await;
            assert_eq!(
                body["reasoning_effort"], expect,
                "effort '{level}' must be sent as '{expect}'"
            );
            assert!(body.get("thinking").is_none());
        }
    }

    #[tokio::test]
    async fn think_more_fallback_sends_high_effort() {
        // Legacy think_more=true with no explicit effort must still produce
        // reasoning_effort=high.
        let body = captured_body(None, true).await;
        assert_eq!(body["reasoning_effort"], "high");
    }

    #[tokio::test]
    async fn no_effort_sends_no_reasoning_fields() {
        // Provider default stays untouched when the user never chose an effort.
        let body = captured_body(None, false).await;
        assert!(body.get("reasoning_effort").is_none());
        assert!(body.get("thinking").is_none());
    }

    #[test]
    fn reasoning_tokens_extracted_from_all_usage_shapes() {
        let nested = serde_json::json!({
            "usage": { "completion_tokens": 100,
                       "completion_tokens_details": { "reasoning_tokens": 64 } }
        });
        assert_eq!(reasoning_tokens_from(&nested), Some(64));
        let flat = serde_json::json!({ "usage": { "reasoning_tokens": 32 } });
        assert_eq!(reasoning_tokens_from(&flat), Some(32));
        let alias = serde_json::json!({
            "usage": { "completion_tokens_details": { "reasoning": 16 } }
        });
        assert_eq!(reasoning_tokens_from(&alias), Some(16));
        let absent = serde_json::json!({ "usage": { "completion_tokens": 10 } });
        assert_eq!(reasoning_tokens_from(&absent), None);
    }

    #[test]
    fn stream_usage_frame_captures_reasoning_tokens() {
        // The streaming usage frame (often sent with the last chunk) must fill the
        // reasoning-token slot alongside completion_tokens.
        let mut out = None;
        let mut reasoning = None;
        let mut asm = ToolCallAssembler::default();
        let line = br#"data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":9,"completion_tokens":41,"completion_tokens_details":{"reasoning_tokens":27}}}"#;
        let ev = parse_data_line(line, &mut out, &mut reasoning, &mut asm).events;
        assert_eq!(out, Some(41));
        assert_eq!(reasoning, Some(27));
        assert!(ev.iter().any(|o| matches!(o, LineOutcome::Finish(_))));
    }
}
