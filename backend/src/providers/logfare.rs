//! Shared OpenAI-compatible Bearer API-key provider adapter.
//!
//! Every inference endpoint Sing AI talks to (Logfare, FreeInference, and any
//! endpoint an administrator adds) uses an OpenAI-compatible protocol. Each
//! endpoint may use Chat Completions or Responses; this adapter handles both wire
//! formats.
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

/// Chat wire protocol used by an OpenAI-compatible endpoint.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChatProtocol {
    #[default]
    ChatCompletions,
    Responses,
}

impl ChatProtocol {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ChatCompletions => "chat_completions",
            Self::Responses => "responses",
        }
    }

    pub fn from_stored(value: &str) -> Self {
        match value {
            "responses" => Self::Responses,
            _ => Self::ChatCompletions,
        }
    }
}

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
    /// Optional outbound User-Agent override (empty = reqwest default). Some
    /// upstreams reject generic client User-Agents with 403; the admin can set
    /// one the endpoint accepts (e.g. a browser string).
    user_agent: String,
    /// Per-operation request paths (operation → path). Empty means the built-in
    /// defaults apply.
    operation_paths: std::collections::HashMap<String, String>,
    chat_protocol: ChatProtocol,
    client: reqwest::Client,
    request_timeout: std::time::Duration,
    /// Number of transient-failure retries performed by the most recent
    /// `post_chat` call. Read by the accounting layer so retried attempts are
    /// recorded as `retry` passes instead of vanishing inside the provider.
    retries_last_call: std::sync::atomic::AtomicUsize,
    /// Whether the most recent failed attempt was a confirmed rejection (429/503
    /// or a connection that never opened) rather than an ambiguous failure.
    last_failure_rejected: std::sync::atomic::AtomicBool,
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
    /// Optional outbound User-Agent override (empty = reqwest default).
    pub user_agent: String,
    /// Per-operation request paths (operation → path). Empty means the built-in
    /// defaults (`/chat/completions`, …) apply.
    pub operation_paths: std::collections::HashMap<String, String>,
    pub chat_protocol: ChatProtocol,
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
            user_agent: String::new(),
            operation_paths: std::collections::HashMap::new(),
            chat_protocol: ChatProtocol::ChatCompletions,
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
            // Reasoning can remain silent for arbitrarily long. Stream lifetime
            // is controlled by the endpoint or cancellation, never an idle timer.
            .tcp_keepalive(std::time::Duration::from_secs(30))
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
            user_agent: cfg.user_agent,
            operation_paths: cfg.operation_paths,
            chat_protocol: cfg.chat_protocol,
            client,
            request_timeout: cfg.timeout,
            retries_last_call: std::sync::atomic::AtomicUsize::new(0),
            last_failure_rejected: std::sync::atomic::AtomicBool::new(false),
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
            user_agent: String::new(),
            operation_paths: std::collections::HashMap::new(),
            chat_protocol: ChatProtocol::ChatCompletions,
        })
    }

    fn with_default_model(mut self, model: String) -> Self {
        if !model.trim().is_empty() {
            self.default_model = model;
        }
        self
    }

    /// The model name to send upstream: the identifier part of the requested
    /// `provider/identifier` ref. The endpoint default is only a fallback, so a
    /// model the user explicitly selected is never silently replaced.
    fn upstream_model(&self, request: &ChatRequest) -> String {
        let prefix = format!("{}/", self.meta.name);
        if let Some(ident) = request.model.strip_prefix(&prefix) {
            if !ident.trim().is_empty() {
                return ident.to_string();
            }
        }
        let default = self.default_model.trim();
        let default = default.strip_prefix(&prefix).unwrap_or(default);
        if !default.is_empty() {
            return default.to_string();
        }
        request.model.clone()
    }

    fn url(&self, path: &str) -> String {
        format!("{}{}", self.base_url, path)
    }

    /// The request path for an operation: the endpoint's override when present,
    /// otherwise the built-in default. Keeps every operation configurable per
    /// endpoint (chat, image generation, image edit, image variation, vision).
    fn operation_url(&self, op: &str) -> String {
        let path = self.operation_paths.get(op).cloned().unwrap_or_else(|| {
            if self.chat_protocol == ChatProtocol::Responses && matches!(op, "chat" | "vision") {
                "/responses".to_string()
            } else {
                crate::providers::endpoints::default_operation_path(op).to_string()
            }
        });
        self.url(&path)
    }

    /// Apply the endpoint's extra headers to a request builder.
    fn with_headers(&self, mut req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        if !self.user_agent.trim().is_empty() {
            // Only override when the endpoint explicitly configures one; a blank
            // value keeps reqwest's default so existing endpoints are unaffected.
            req = req.header(reqwest::header::USER_AGENT, self.user_agent.trim());
        }
        for (k, v) in &self.extra_headers {
            req = req.header(k.as_str(), v.as_str());
        }
        req
    }

    /// Build the JSON body for a completion request. `stream` toggles SSE.
    fn body(&self, request: &ChatRequest, stream: bool) -> serde_json::Value {
        if self.chat_protocol == ChatProtocol::Responses {
            return self.responses_body(request, stream);
        }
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
            "model": self.upstream_model(request),
            "messages": messages,
            "stream": stream,
        });
        if stream {
            body["stream_options"] = serde_json::json!({ "include_usage": true });
        }
        if let Some(tokens) = request.max_output_tokens {
            body["max_tokens"] = serde_json::json!(tokens);
        }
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
        // Preserve supported effort values. `ultra` is accepted as an internal
        // alias for `max`; the chat loop handles explicit provider rejections.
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
            if let Some(obj) = body.as_object_mut() {
                obj.insert(
                    "reasoning_effort".to_string(),
                    serde_json::json!(if level == "ultra" { "max" } else { level }),
                );
            }
        }
        body
    }

    fn responses_body(&self, request: &ChatRequest, stream: bool) -> serde_json::Value {
        let mut input = Vec::new();
        for message in &request.messages {
            if message.role == ChatRole::Tool {
                input.push(serde_json::json!({
                    "type": "function_call_output",
                    "call_id": message.tool_call_id.as_deref().unwrap_or_default(),
                    "output": message.content,
                }));
                continue;
            }

            if !message.content.is_empty() || !message.images.is_empty() {
                let content = if message.images.is_empty() {
                    serde_json::json!(message.content)
                } else {
                    let mut parts = Vec::with_capacity(message.images.len() + 1);
                    if !message.content.trim().is_empty() {
                        parts.push(
                            serde_json::json!({ "type": "input_text", "text": message.content }),
                        );
                    }
                    for image in &message.images {
                        parts
                            .push(serde_json::json!({ "type": "input_image", "image_url": image }));
                    }
                    serde_json::Value::Array(parts)
                };
                input.push(serde_json::json!({
                    "role": message.role.as_str(),
                    "content": content,
                }));
            }

            if let Some(calls) = &message.tool_calls {
                for call in calls {
                    input.push(serde_json::json!({
                        "type": "function_call",
                        "call_id": call.id,
                        "name": call.name,
                        "arguments": call.arguments,
                    }));
                }
            }
        }

        let mut body = serde_json::json!({
            "model": self.upstream_model(request),
            "input": input,
            "stream": stream,
            "store": false,
        });
        if let Some(tools) = &request.tools {
            if !tools.is_empty() {
                body["tools"] = serde_json::Value::Array(
                    tools
                        .iter()
                        .map(|tool| {
                            serde_json::json!({
                                "type": "function",
                                "name": tool.name,
                                "description": tool.description,
                                "parameters": tool.parameters,
                            })
                        })
                        .collect(),
                );
                body["tool_choice"] = serde_json::json!("auto");
            }
        }
        if let Some(tokens) = request.max_output_tokens {
            body["max_output_tokens"] = serde_json::json!(tokens);
        }
        if let Some(level) = request
            .reasoning_effort
            .as_deref()
            .or(if request.think_more {
                Some("high")
            } else {
                None
            })
        {
            body["reasoning"] =
                serde_json::json!({ "effort": if level == "ultra" { "max" } else { level } });
        }
        if stream && request.public_progress && request.reasoning_effort.as_deref() != Some("none")
        {
            body["reasoning"]["summary"] = serde_json::json!("auto");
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
        self.retries_last_call
            .store(0, std::sync::atomic::Ordering::Relaxed);
        self.last_failure_rejected
            .store(false, std::sync::atomic::Ordering::Relaxed);
        let max_attempts = self.retry_count.max(1);

        let mut last_resp: Option<reqwest::Response> = None;
        for attempt in 0..max_attempts {
            if attempt > 0 {
                self.retries_last_call
                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            }
            let mut request = self
                .with_headers(self.client.post(url).bearer_auth(&self.api_key))
                .json(body);
            if body.get("stream").and_then(|v| v.as_bool()) == Some(true) {
                // Avoid waiting for a compressor or intermediary to fill a block
                // before forwarding small function argument deltas. Respect
                // endpoint-specific overrides, including mixed-case keys.
                for (name, value) in [
                    ("accept", "text/event-stream"),
                    ("accept-encoding", "identity"),
                    ("cache-control", "no-cache, no-transform"),
                ] {
                    if !self
                        .extra_headers
                        .iter()
                        .any(|(k, _)| k.eq_ignore_ascii_case(name))
                    {
                        request = request.header(name, value);
                    }
                }
            } else {
                request = request.timeout(self.request_timeout);
            }
            let sent = tokio::select! {
                biased;
                _ = wait_for_cancellation(cancellation) => anyhow::bail!("request cancelled"),
                result = request.send() => result,
            };
            let resp = match sent {
                Ok(resp) => resp,
                Err(e) => {
                    // The request never reached a processing provider. That is
                    // transient when more attempts remain (retry with backoff
                    // like 429/5xx); only after the final attempt is it a
                    // CONFIRMED rejection that is never charged. The full error
                    // source chain is surfaced, not just reqwest's generic
                    // top-level Display.
                    let detail = error_chain(&e);
                    if attempt + 1 == max_attempts {
                        self.last_failure_rejected
                            .store(true, std::sync::atomic::Ordering::Relaxed);
                        return Err(anyhow::anyhow!(
                            "{} request failed: {detail}",
                            self.meta.label
                        ));
                    }
                    if *cancellation.borrow() {
                        self.last_failure_rejected
                            .store(true, std::sync::atomic::Ordering::Relaxed);
                        return Err(anyhow::anyhow!(
                            "{} request failed: {detail}",
                            self.meta.label
                        ));
                    }
                    tracing::warn!(provider = %self.meta.name, attempt, "{detail}");
                    tokio::select! {
                        biased;
                        _ = wait_for_cancellation(cancellation) => anyhow::bail!("request cancelled"),
                        _ = tokio::time::sleep(std::time::Duration::from_millis(backoff_base_ms << attempt)) => {},
                    }
                    continue;
                }
            };
            let status = resp.status();
            if status == StatusCode::OK {
                return Ok(resp);
            }
            // Non-retriable (auth, validation, not-found, too-large, etc.) → stop.
            if status != StatusCode::TOO_MANY_REQUESTS && !status.is_server_error() {
                // A 4xx rejection is confirmed unprocessed.
                self.last_failure_rejected
                    .store(true, std::sync::atomic::Ordering::Relaxed);
                return Ok(resp);
            }
            // Transient (429 / 5xx): back off and retry, or hand back the response
            // on the final attempt so the caller can emit a clean error.
            last_resp = Some(resp);
            if attempt + 1 == max_attempts {
                // Only a 429 is a CONFIRMED rejection: the provider refused the
                // request before processing it. A 5xx is AMBIGUOUS — the upstream
                // may have processed the request and failed afterwards — so it is
                // deliberately NOT marked rejected and is charged conservatively.
                if status == StatusCode::TOO_MANY_REQUESTS {
                    self.last_failure_rejected
                        .store(true, std::sync::atomic::Ordering::Relaxed);
                }
                break;
            }
            let wait = std::time::Duration::from_millis(backoff_base_ms << attempt);
            if *cancellation.borrow() {
                break;
            }
            tokio::select! {
                biased;
                _ = wait_for_cancellation(cancellation) => anyhow::bail!("request cancelled"),
                _ = tokio::time::sleep(wait) => {},
            }
        }
        last_resp.ok_or_else(|| anyhow::anyhow!("{} request failed", self.meta.label))
    }
}

#[async_trait]
impl Provider for OpenAiCompatProvider {
    fn name(&self) -> &str {
        &self.meta.name
    }

    fn retries_last_call(&self) -> usize {
        self.retries_last_call
            .load(std::sync::atomic::Ordering::Relaxed)
    }

    fn last_failure_rejected(&self) -> bool {
        self.last_failure_rejected
            .load(std::sync::atomic::Ordering::Relaxed)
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
        let url = self.operation_url("chat");

        let (_cancel_tx, mut cancel_complete) = watch::channel(false);
        let resp = self
            .post_chat(&url, &body, &mut cancel_complete, 1000)
            .await?;

        let status = resp.status();
        if status != StatusCode::OK {
            let text = resp.text().await.unwrap_or_default();
            return Err(self.http_error(status, &text));
        }

        let payload: serde_json::Value = resp.json().await.map_err(|e| {
            anyhow::anyhow!("{} invalid JSON: {}", self.meta.label, error_chain(&e))
        })?;

        let (content, input_tokens, output_tokens, reasoning_tokens, cached_input_tokens) =
            match self.chat_protocol {
                ChatProtocol::ChatCompletions => (
                    payload
                        .pointer("/choices/0/message/content")
                        .and_then(|v| v.as_str())
                        .unwrap_or_default()
                        .to_string(),
                    payload
                        .pointer("/usage/prompt_tokens")
                        .and_then(|v| v.as_u64()),
                    payload
                        .pointer("/usage/completion_tokens")
                        .and_then(|v| v.as_u64()),
                    reasoning_tokens_from(&payload),
                    cached_input_tokens_from(&payload),
                ),
                ChatProtocol::Responses => {
                    let usage = response_usage(&payload);
                    (
                        response_text_from(&payload),
                        usage.get("input_tokens").and_then(|v| v.as_u64()),
                        usage.get("output_tokens").and_then(|v| v.as_u64()),
                        usage
                            .pointer("/output_tokens_details/reasoning_tokens")
                            .and_then(|v| v.as_u64()),
                        usage
                            .pointer("/input_tokens_details/cached_tokens")
                            .and_then(|v| v.as_u64()),
                    )
                }
            };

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
        let mut request = request;
        let notices = super::tool_notice::Notices::for_request(&mut request);
        let mut body = self.body(&request, true);
        let url = self.operation_url("chat");

        let mut cancel_retry = cancellation.clone();
        let resp = loop {
            let resp = self.post_chat(&url, &body, &mut cancel_retry, 1000).await?;
            let status = resp.status();
            if status == StatusCode::OK {
                break resp;
            }
            let retry_after = resp
                .headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok())
                .map(|s| s.to_string());
            let text = resp.text().await.unwrap_or_default();
            // Only retry a rejected request when this optional field was the
            // problem. Removing the field bounds fallback to one attempt and
            // keeps the selected effort, tools and messages intact.
            if body.pointer("/reasoning/summary").is_some() && rejects_summary(status, &text) {
                if let Some(options) = body["reasoning"].as_object_mut() {
                    options.remove("summary");
                    if options.is_empty() {
                        body.as_object_mut().unwrap().remove("reasoning");
                    }
                    continue;
                }
            }
            return Err(self.http_error_with_retry(status, &text, retry_after.as_deref()));
        };

        let input_tokens: Option<u64> = None;
        // Development diagnostics — timestamps only, no credentials/messages.
        tracing::debug!(
            provider = self.meta.name,
            step = "provider_request_begins",
            "stream diag"
        );
        let stream = stream_openai_events(
            resp,
            cancellation,
            input_tokens,
            self.meta.name.clone(),
            self.chat_protocol,
        );
        match notices {
            Some(notices) => Ok(Box::pin(notices.observe(stream))),
            None => Ok(Box::pin(stream)),
        }
    }
}

fn rejects_summary(status: StatusCode, detail: &str) -> bool {
    if !matches!(
        status,
        StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY
    ) {
        return false;
    }
    let detail = detail.to_ascii_lowercase();
    (detail.contains("summary") || detail.contains("reasoning summaries"))
        && [
            "unsupported",
            "not support",
            "unknown",
            "unrecognized",
            "not permitted",
            "not allowed",
            "not available",
            "extra_forbidden",
            "invalid value",
            "must be verified",
        ]
        .iter()
        .any(|reason| detail.contains(reason))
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
    protocol: ChatProtocol,
) -> impl Stream<Item = anyhow::Result<StreamEvent>> + Send {
    // Capture the response's framing metadata BEFORE the body is consumed, so a
    // mid-stream failure can be diagnosed with the actual response context
    // (status, content-type, ...) instead of a bare "error decoding response
    // body" whose cause hides one level down in the error source chain.
    let status = resp.status();
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let content_length = resp
        .headers()
        .get(reqwest::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let transfer_encoding = resp
        .headers()
        .get(reqwest::header::TRANSFER_ENCODING)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let byte_stream = resp.bytes_stream();

    async_stream::try_stream! {
        futures::pin_mut!(byte_stream);
        let mut line_buf: Vec<u8> = Vec::with_capacity(256);
        let mut input_tokens = input_tokens;
        let mut output_tokens: Option<u64> = None;
        let mut reasoning_tokens: Option<u64> = None;
        let mut cached_input_tokens: Option<u64> = None;
        let mut finish_reason: Option<crate::providers::traits::FinishReason> = None;
        // Set when a valid terminal finish signal (stop / length / tool-calls) was
        // received, so an EOF without the `[DONE]` marker is still a clean finish
        // and is NOT mislabelled as incomplete.
        let mut terminal_completed = false;
        // Chat Completions sends usage AFTER finish_reason, often in a separate
        // network chunk. Allow a bounded drain for relays that never send [DONE].
        let mut usage_deadline = None;
        let mut tool_assembler = ToolCallAssembler::default();
        let mut response_tool_assembler = ResponseToolCallAssembler::default();
        let mut dsml_filter = DsmlContentFilter::default();
        let mut saw_response_text_delta = false;
        let mut first_upstream_bytes = true;
        let mut first_content_event = true;
        let mut sent_thinking_start = false;
        let stream_started = std::time::Instant::now();
        let mut received_bytes: u64 = 0;

        loop {
            if *cancellation.borrow() {
                break;
            }
            let next = tokio::select! {
                biased;
                _ = wait_for_cancellation(&mut cancellation) => break,
                _ = async {
                    match usage_deadline {
                        Some(deadline) => tokio::time::sleep_until(deadline).await,
                        None => std::future::pending::<()>().await,
                    }
                } => break,
                c = byte_stream.next() => c,
            };

            let eof = next.is_none();
            // The buffered prefix was already scanned and contains no newline.
            let mut search = line_buf.len();
            if let Some(chunk) = next {
                let chunk = match chunk {
                    Ok(c) => c,
                    Err(e) => {
                        // Unwrap the FULL error source chain: reqwest's top-level
                        // Display is a generic "error decoding response body";
                        // deeper. Attach the response's framing metadata too.
                        let chain = error_chain(&e);
                        let detail = format!(
                            "{provider} stream error after {received_bytes}B in {}ms \
                             [status={status} content_type={} content_length={} transfer_encoding={}] \
                             {chain}",
                            stream_started.elapsed().as_millis(),
                            content_type.as_deref().unwrap_or("?"),
                            content_length.as_deref().unwrap_or("?"),
                            transfer_encoding.as_deref().unwrap_or("?"),
                        );
                        tracing::warn!(provider, status = %status, received_bytes, "{detail}");
                        Err(anyhow::anyhow!("{detail}"))?
                    }
                };
                if first_upstream_bytes {
                    first_upstream_bytes = false;
                    // A provider that compresses its SSE body without honoring
                    // compressible transport negotiation makes every chunk
                    // unreadable — name that failure explicitly.
                    if chunk.starts_with(&[0x1f, 0x8b]) {
                        tracing::error!(
                            provider,
                            status = %status,
                            "provider returned a gzip-compressed response body"
                        );
                        Err(anyhow::anyhow!(
                            "{provider} stream error: gzip-compressed response body \
                             (status={status}); the endpoint is compressing its SSE stream"
                        ))?;
                    }
                    tracing::debug!(provider, step = "first_upstream_bytes", "stream diag");
                }
                received_bytes += chunk.len() as u64;
                line_buf.extend_from_slice(&chunk);
            }

            // At EOF, process the final data line even if it lacks a newline.
            if eof && !line_buf.is_empty() && !line_buf.ends_with(b"\n") {
                line_buf.push(b'\n');
            }
            // Moving the full tail for every short delta makes bursts quadratic.
            // Borrow each line in place, compacting the partial tail only once.
            let mut consumed = 0;
            while let Some(size) = find_line_end(&line_buf[search..]) {
                let end = search + size;
                let line = &line_buf[consumed..end - 1];
                let line = line.strip_suffix(b"\r").unwrap_or(line);
                consumed = end;
                search = end;
                let parsed = match protocol {
                    ChatProtocol::ChatCompletions => {
                        if let Some(data) = line.strip_prefix(b"data:") {
                            if let Ok(payload) = serde_json::from_slice::<serde_json::Value>(trim_leading_spaces(data)) {
                                if let Some(value) = payload.pointer("/usage/prompt_tokens").and_then(|v| v.as_u64()) {
                                    input_tokens = Some(value);
                                }
                            }
                        }
                        parse_data_line(line, &mut output_tokens, &mut reasoning_tokens, &mut cached_input_tokens, &mut tool_assembler)
                    },
                    ChatProtocol::Responses => parse_response_data_line(line, &mut input_tokens, &mut output_tokens, &mut reasoning_tokens, &mut cached_input_tokens, &mut response_tool_assembler, &mut saw_response_text_delta),
                };
                for outcome in parsed.events {
                match outcome {
                    LineOutcome::Delta(text) => {
                        let (visible, dsml_calls) = dsml_filter.push(&text);
                        if !visible.is_empty() {
                            if first_content_event {
                                first_content_event = false;
                                tracing::debug!(provider, step = "first_content_event_parsed", "stream diag");
                            }
                            yield StreamEvent::Delta(visible);
                        }
                        for event in dsml_filter.preview_events.drain(..) { yield event; }
                        for call in dsml_calls {
                            yield StreamEvent::ToolCall(call);
                        }
                    }
                    LineOutcome::PublicSummary(text) => {
                        sent_thinking_start = true;
                        yield StreamEvent::Thinking(text);
                    }
                    LineOutcome::ThinkingStarted => {
                        // Raw reasoning only signals that the phase has started.
                        if !sent_thinking_start {
                            sent_thinking_start = true;
                            yield StreamEvent::ThinkingStarted;
                        }
                    }
                    LineOutcome::ToolCalls(calls) => {
                        // A final snapshot may supply missing arguments or the
                        // first tool name. Preserve any preceding prose in the frame.
                        for event in tool_assembler.final_previews.drain(..).chain(response_tool_assembler.final_previews.drain(..)) {
                            yield event;
                        }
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
                        let (tail, dsml_calls) = dsml_filter.finish();
                        if !tail.is_empty() {
                            yield StreamEvent::Delta(tail);
                        }
                        for call in dsml_calls {
                            yield StreamEvent::ToolCall(call);
                        }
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
                    LineOutcome::Error => {
                        Err(anyhow::anyhow!("{provider} stream reported a provider or policy failure"))?;
                    }
                }
                }
                for (index, call) in tool_assembler.calls.iter_mut().enumerate() {
                    if let Some(event) = call.progress.update(index, &call.id, &call.name, &call.arguments) { yield event; }
                }
                for (index, call) in response_tool_assembler.calls.iter_mut().enumerate() {
                    if let Some(event) = call.progress.update(index, &call.call_id, &call.name, &call.arguments) { yield event; }
                }
            }

            if consumed > 0 { line_buf.drain(..consumed); }

            // Responses carries usage in its semantic terminal event. Chat
            // Completions may send a separate choices:[] usage chunk afterwards.
            if eof || (terminal_completed && (protocol == ChatProtocol::Responses || input_tokens.is_some())) {
                break;
            }
            if terminal_completed && usage_deadline.is_none() {
                usage_deadline = Some(tokio::time::Instant::now() + std::time::Duration::from_secs(2));
            }
        }

        // Upstream closed without a `[DONE]` marker. This is only actually
        // incomplete when NO valid terminal finish reason was received: a provider
        // that sent `finish_reason:"stop"` (or a length/tool-call signal) finished
        // cleanly, whether or not it emitted `[DONE]`. A silent EOF with no finish
        // reason is an interrupted stream → `Incomplete` (so the caller keeps the
        // partial but does not present it as a completed answer).
        let (tail, dsml_calls) = dsml_filter.finish();
        if !tail.is_empty() {
            yield StreamEvent::Delta(tail);
        }
        for call in dsml_calls {
            yield StreamEvent::ToolCall(call);
        }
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
    final_previews: Vec<StreamEvent>,
}

#[derive(Debug, Default)]
struct InProgressCall {
    progress: super::tool_progress::Progress,
    id: String,
    name: String,
    arguments: String,
}

// A new provider stream starts at index zero on every tool pass. Synthetic
// IDs must remain distinct across passes within the same conversation turn.
fn synthetic_call_id() -> String {
    format!("call_{}", uuid::Uuid::new_v4().simple())
}

fn tool_id<'a>(value: &'a serde_json::Value, key: &str) -> Option<&'a str> {
    value
        .get(key)?
        .as_str()
        .filter(|s| !s.is_empty() && *s != "null")
}

// A relay may send a final message or output item after streaming some or
// all of its arguments. Never append that snapshot to the deltas, or let an
// empty placeholder clear them when a name or ID arrives late.
fn apply_argument_snapshot(
    arguments: &mut String,
    progress: &mut super::tool_progress::Progress,
    value: &serde_json::Value,
) {
    let serialized;
    let snapshot = match value {
        serde_json::Value::String(s) if !s.is_empty() => s.as_str(),
        serde_json::Value::Object(_) | serde_json::Value::Array(_) => {
            serialized = value.to_string();
            &serialized
        }
        _ => return,
    };
    if !snapshot.starts_with(arguments.as_str()) {
        *progress = Default::default();
    }
    if snapshot != arguments {
        arguments.clear();
        arguments.push_str(snapshot);
    }
}

impl ToolCallAssembler {
    /// Absorb one `delta.tool_calls` fragment, accumulating it into the
    /// per-index call. Does NOT emit yet: OpenAI streams `id`+`name` first and
    /// `arguments` in follow-up fragments, and emitting too early truncates the
    /// arguments (which made tools fail with ✕). Calls are emitted via
    /// [`Self::finish_calls`] when the provider signals `finish_reason="tool_calls"`.
    ///
    /// Handles OpenAI-compatible provider quirks (notably Gemini relays):
    /// - Missing or `null` `index`: starts a new slot when a new `id` or `name`
    ///   arrives after an existing named call, otherwise appends to the latest slot.
    /// - JSON-object `arguments` instead of a JSON string.
    fn absorb(&mut self, entry: &serde_json::Value) {
        self.absorb_part(entry, None);
    }

    fn absorb_part(&mut self, entry: &serde_json::Value, snapshot: Option<usize>) {
        let entry_id = tool_id(entry, "id").or_else(|| tool_id(entry, "call_id"));
        // Some compatible relays flatten the function into the tool call
        // itself, or use a nested name followed by flat argument deltas.
        let function = entry.get("function").unwrap_or(entry);
        let entry_name = function
            .get("name")
            .or_else(|| entry.get("name"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty());

        let supplied_args = function
            .get("arguments")
            .or_else(|| function.get("parameters"))
            .or_else(|| entry.get("arguments"))
            .or_else(|| entry.get("parameters"));
        let index = if let Some(i) = entry.get("index").and_then(|v| v.as_u64()) {
            i as usize
        } else if let Some(i) = entry_id.and_then(|id| self.calls.iter().position(|c| c.id == id)) {
            i
        } else if let Some(position) = snapshot {
            // A late snapshot may contain only a subset of the calls. Don't
            // overwrite another identified call just because the array shifted.
            if entry_id.is_some() && self.calls.get(position).is_some_and(|c| !c.id.is_empty()) {
                self.calls.len()
            } else {
                position
            }
        } else if let Some(last) = self.calls.last() {
            // Missing index: an unmatched ID starts a new call unless the
            // current draft has no ID yet. Repeated names can be fragments.
            let new_id = entry_id.is_some() && !last.id.is_empty();
            let new_name = entry_name.is_some_and(|n| !last.name.is_empty() && n != last.name);
            let complete = entry_name.is_some()
                && supplied_args.is_some_and(|v| !v.is_null() && v.as_str() != Some(""))
                && !last.name.is_empty()
                && matches!(
                    last.arguments.trim_end().as_bytes().last(),
                    Some(b'}' | b']')
                )
                && serde_json::from_str::<serde_json::Value>(last.arguments.trim())
                    .is_ok_and(|v| v.is_object() || v.is_array());
            if new_id || new_name || complete {
                self.calls.len()
            } else {
                self.calls.len() - 1
            }
        } else {
            0
        };
        if index >= 256 {
            return;
        }
        while self.calls.len() <= index {
            self.calls.push(InProgressCall::default());
        }
        let call = &mut self.calls[index];
        if let Some(id) = entry_id {
            if snapshot.is_some() || id.starts_with(&call.id) {
                id.clone_into(&mut call.id);
            } else if !call.id.ends_with(id) {
                call.id.push_str(id);
            }
        }
        if let Some(name) = entry_name {
            if snapshot.is_some() || name.starts_with(&call.name) {
                name.clone_into(&mut call.name);
            } else if !call.name.ends_with(name) {
                call.name.push_str(name);
            }
        }
        if let Some(value) = supplied_args {
            if let (None, Some(delta)) = (snapshot, value.as_str()) {
                call.arguments.push_str(delta);
            } else {
                apply_argument_snapshot(&mut call.arguments, &mut call.progress, value);
            }
        }
    }

    /// Emit every fully-assembled call (has a non-empty name; synthesizes a stable
    /// id if the provider omitted `id`, as some Gemini relays do). Clears the
    /// assembler so a subsequent turn can reuse it.
    fn finish_calls(&mut self) -> Vec<ProviderToolCall> {
        let mut out = Vec::new();
        for (idx, mut call) in std::mem::take(&mut self.calls).into_iter().enumerate() {
            if !call.name.is_empty() {
                let id = if call.id.is_empty() || call.id == "null" {
                    synthetic_call_id()
                } else {
                    call.id
                };
                if let Some(event) = call.progress.update(idx, &id, &call.name, &call.arguments) {
                    self.final_previews.push(event);
                }
                out.push(ProviderToolCall {
                    id,
                    name: call.name,
                    arguments: call.arguments,
                });
            }
        }
        out
    }
}

/// Streaming filter for DeepSeek-style DSML tool-call markup leaked into
/// `delta.content` (e.g. `<｜DSML｜tool_calls><｜DSML｜invoke name="edit_file">...`).
///
/// Normal text without `<` streams with zero delay; when `<` appears, only a
/// strict prefix of `<｜DSML｜` or `<|DSML|` is held until disambiguated. Any
/// leaked DSML block is stripped from visible text and converted into real
/// `ProviderToolCall`s so the tool loop validates/executes them instead of
/// dumping raw markup and terminating the run.
#[derive(Debug, Default)]
struct DsmlContentFilter {
    pending: String,
    in_block: bool,
    next_call_idx: usize,
    preview: DsmlPreview,
    preview_events: Vec<StreamEvent>,
}

const DSML_OPEN_FULL: &str = "<\u{ff5c}DSML\u{ff5c}";
const DSML_OPEN_ASCII: &str = "<|DSML|";

/// Observe each DSML invoke and its display fields as they arrive. The actual
/// parser still owns execution and receives the original block unchanged.
#[derive(Default, Debug)]
struct DsmlPreview {
    cursor: usize,
    invoke: Option<String>,
    ids: Vec<String>,
    parameter: Option<(super::tool_progress::Field, usize)>,
    progress: super::tool_progress::Progress,
}

impl DsmlPreview {
    fn publish(&mut self, base: usize, events: &mut Vec<StreamEvent>) {
        if let Some(name) = self.invoke.as_deref() {
            let index = self.ids.len() - 1;
            if let Some(event) = self.progress.report(base + index, &self.ids[index], name) {
                events.push(event);
            }
        }
    }

    fn scan(&mut self, block: &str, base: usize, events: &mut Vec<StreamEvent>) {
        use super::tool_progress::Field;
        while self.cursor < block.len() {
            let tail = &block[self.cursor..];
            let n = tail.find('<').unwrap_or(tail.len());
            if n > 0 {
                if matches!(self.parameter, Some((Field::Body, _))) {
                    self.progress.raw_body(&tail[..n]);
                }
                self.cursor += n;
                continue;
            }
            // Hold a partial delimiter across chunks, including a split closing tag.
            let markers = ["<|DSML|", "<｜DSML｜", "</|DSML|", "</｜DSML｜"];
            if markers.iter().any(|m| m.starts_with(tail)) {
                break;
            }
            let Some(prefix) = markers.iter().find(|m| tail.starts_with(**m)) else {
                if matches!(self.parameter, Some((Field::Body, _))) {
                    self.progress.raw_body("<");
                }
                self.cursor += 1;
                continue;
            };
            let Some(end) = tail.find('>') else {
                break;
            };
            let tag = &tail[..=end];
            let kind = tail[prefix.len()..end]
                .split_whitespace()
                .next()
                .unwrap_or_default();
            self.cursor += tag.len();
            if let Some((field, start)) = self.parameter {
                if prefix.starts_with("</") && kind == "parameter" {
                    self.progress
                        .raw_label(field, &block[start..self.cursor - tag.len()]);
                    self.parameter = None;
                }
                continue;
            }
            if prefix.starts_with("</") {
                continue;
            }
            if kind == "invoke" {
                // One content delta can contain several sibling calls. Flush
                // the preceding preview before advancing to the next invoke.
                self.publish(base, events);
                self.progress = Default::default();
                self.invoke = extract_xml_attr(tag, "name").filter(|name| !name.is_empty());
                if self.invoke.is_some() {
                    self.ids.push(synthetic_call_id());
                }
            } else if kind == "parameter" {
                if let (Some(tool), Some(key)) = (&self.invoke, extract_xml_attr(tag, "name")) {
                    self.parameter = Some((Field::for_tool(tool, &key), self.cursor));
                }
            }
        }
        self.publish(base, events);
    }
}

impl DsmlContentFilter {
    fn push(&mut self, chunk: &str) -> (String, Vec<ProviderToolCall>) {
        self.pending.push_str(chunk);
        let mut visible = String::new();
        let mut calls = Vec::new();
        loop {
            if !self.in_block {
                let Some(lt) = self.pending.find('<') else {
                    visible.push_str(&self.pending);
                    self.pending.clear();
                    break;
                };
                if lt > 0 {
                    visible.push_str(&self.pending[..lt]);
                    self.pending.drain(..lt);
                }
                if self.pending.starts_with(DSML_OPEN_FULL)
                    || self.pending.starts_with(DSML_OPEN_ASCII)
                {
                    self.in_block = true;
                    continue;
                }
                if DSML_OPEN_FULL.starts_with(&self.pending)
                    || DSML_OPEN_ASCII.starts_with(&self.pending)
                {
                    // Potential DSML opener split across SSE chunks; wait for next bytes.
                    break;
                }
                // Ordinary `<` (HTML, comparison, etc.) — flush it immediately.
                visible.push('<');
                self.pending.drain(..1);
            } else {
                let closes_with_tool_calls = self
                    .pending
                    .starts_with(&format!("{DSML_OPEN_FULL}tool_calls"))
                    || self
                        .pending
                        .starts_with(&format!("{DSML_OPEN_ASCII}tool_calls"));
                // The observer leaves its cursor at any split delimiter. Avoid
                // rescanning the entire file on each incremental content chunk.
                let remaining = &self.pending[self.preview.cursor..];
                let close_tag = if closes_with_tool_calls {
                    find_dsml_tag(remaining, true, "tool_calls")
                } else {
                    find_dsml_tag(remaining, true, "invoke")
                        .or_else(|| find_dsml_tag(remaining, true, "tool_calls"))
                }
                .map(|(start, end)| (start, end + self.preview.cursor));
                let limit = close_tag.map_or(self.pending.len(), |(_, end)| end);
                self.preview.scan(
                    &self.pending[..limit],
                    self.next_call_idx,
                    &mut self.preview_events,
                );
                if let Some((_, end)) = close_tag {
                    let block: String = self.pending.drain(..end).collect();
                    calls.extend(self.parse_invokes(&block));
                    self.preview = DsmlPreview::default();
                    self.in_block = false;
                    continue;
                }
                break;
            }
        }
        (visible, calls)
    }

    fn finish(&mut self) -> (String, Vec<ProviderToolCall>) {
        if !self.in_block {
            return (std::mem::take(&mut self.pending), Vec::new());
        }
        let block = std::mem::take(&mut self.pending);
        self.in_block = false;
        let calls = self.parse_invokes(&block);
        (String::new(), calls)
    }

    fn parse_invokes(&mut self, block: &str) -> Vec<ProviderToolCall> {
        let mut out = Vec::new();
        let mut rest = block;
        while let Some((open_start, open_end)) = find_dsml_tag(rest, false, "invoke") {
            let open_tag = &rest[open_start..open_end];
            let after_open = &rest[open_end..];
            let (body, advance) =
                if let Some((close_start, close_end)) = find_dsml_tag(after_open, true, "invoke") {
                    (&after_open[..close_start], open_end + close_end)
                } else {
                    (after_open, rest.len())
                };
            if let Some(name) = extract_xml_attr(open_tag, "name") {
                if !name.is_empty() {
                    let mut map = serde_json::Map::new();
                    let mut p_rest = body;
                    while let Some((ps, pe)) = find_dsml_tag(p_rest, false, "parameter") {
                        let p_open = &p_rest[ps..pe];
                        let p_after = &p_rest[pe..];
                        let Some((pcs, pce)) = find_dsml_tag(p_after, true, "parameter") else {
                            break;
                        };
                        let raw_val = &p_after[..pcs];
                        if let Some(key) = extract_xml_attr(p_open, "name") {
                            let is_string =
                                extract_xml_attr(p_open, "string").as_deref() != Some("false");
                            let val = if !is_string {
                                serde_json::from_str::<serde_json::Value>(raw_val.trim())
                                    .unwrap_or_else(|_| {
                                        serde_json::Value::String(raw_val.to_string())
                                    })
                            } else {
                                serde_json::Value::String(raw_val.to_string())
                            };
                            map.insert(key, val);
                        }
                        p_rest = &p_after[pce..];
                    }
                    let id = self
                        .preview
                        .ids
                        .get(out.len())
                        .cloned()
                        .unwrap_or_else(synthetic_call_id);
                    self.next_call_idx += 1;
                    out.push(ProviderToolCall {
                        id,
                        name,
                        arguments: serde_json::Value::Object(map).to_string(),
                    });
                }
            }
            rest = &rest[advance..];
        }
        out
    }
}

/// Find the byte span `(start, end_exclusive)` of `<｜DSML｜{tag}...>` or
/// `</｜DSML｜{tag}>` (fullwidth `｜` or ASCII `|`).
fn find_dsml_tag(s: &str, closing: bool, tag: &str) -> Option<(usize, usize)> {
    let prefixes = if closing {
        [
            format!("</\u{ff5c}DSML\u{ff5c}{tag}"),
            format!("</|DSML|{tag}"),
        ]
    } else {
        [
            format!("<\u{ff5c}DSML\u{ff5c}{tag}"),
            format!("<|DSML|{tag}"),
        ]
    };
    let mut best: Option<(usize, usize)> = None;
    for prefix in &prefixes {
        let mut offset = 0;
        while let Some(rel) = s[offset..].find(prefix.as_str()) {
            let start = offset + rel;
            let after_name = start + prefix.len();
            let boundary_ok = s[after_name..]
                .chars()
                .next()
                .map(|c| c.is_whitespace() || c == '>' || c == '/')
                .unwrap_or(false);
            if boundary_ok {
                if let Some(gt) = s[after_name..].find('>') {
                    let end = after_name + gt + 1;
                    if best.map(|(b, _)| start < b).unwrap_or(true) {
                        best = Some((start, end));
                    }
                    break;
                }
            }
            offset = after_name;
        }
    }
    best
}

/// Extract `attr="value"` or `attr='value'` from an XML-like opening tag.
fn extract_xml_attr(tag: &str, attr: &str) -> Option<String> {
    for quote in ['"', '\''] {
        let needle = format!("{attr}={quote}");
        if let Some(pos) = tag.find(&needle) {
            let start = pos + needle.len();
            if let Some(end) = tag[start..].find(quote) {
                return Some(tag[start..start + end].to_string());
            }
        }
    }
    None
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
    PublicSummary(String),
    Delta(String),
    ThinkingStarted,
    /// One or more COMPLETE tool calls (emitted when `finish_reason` signals the
    /// argument streaming has finished).
    ToolCalls(Vec<ProviderToolCall>),
    /// The provider signalled a non-default finish reason (e.g. output limit).
    Finish(crate::providers::traits::FinishReason),
    Done,
    Error,
}

impl LineOutcomes {
    fn push(&mut self, e: LineOutcome) {
        self.events.push(e);
    }
}

#[derive(Debug, Default)]
struct ResponseToolCallAssembler {
    // The vector index is the stable preview slot. Output indexes may
    // change on a terminal snapshot and include non-tool items.
    calls: Vec<ResponseInProgressCall>,
    final_previews: Vec<StreamEvent>,
    // Summary parts are separate paragraphs, not adjacent token fragments.
    // Keep their identity so .done snapshots never duplicate streamed deltas.
    reasoning_parts: std::collections::HashMap<(String, u64), String>,
    last_reasoning_part: Option<(String, u64)>,
}

#[derive(Debug, Default)]
struct ResponseInProgressCall {
    progress: super::tool_progress::Progress,
    item_id: String,
    call_id: String,
    name: String,
    arguments: String,
    output_index: Option<u64>,
}

impl ResponseToolCallAssembler {
    fn reasoning_text(
        &mut self,
        event: &serde_json::Value,
        text: &str,
        snapshot: bool,
    ) -> Option<String> {
        if text.is_empty() {
            return None;
        }
        let item_id = event
            .get("item_id")
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| {
                event
                    .get("output_index")
                    .map(ToString::to_string)
                    .unwrap_or_default()
            });
        let key = (
            item_id,
            event
                .get("summary_index")
                .and_then(|v| v.as_u64())
                .unwrap_or(0),
        );
        let previous = self.reasoning_parts.entry(key.clone()).or_default();
        let delta = if snapshot {
            // A final snapshot can supply a missing suffix, never replay the part.
            text.strip_prefix(previous.as_str()).unwrap_or("")
        } else {
            text
        };
        if delta.is_empty() {
            return None;
        }
        let boundary = self
            .last_reasoning_part
            .as_ref()
            .is_some_and(|last| last != &key);
        previous.push_str(delta);
        self.last_reasoning_part = Some(key);
        Some(if boundary {
            format!("\n\n{delta}")
        } else {
            delta.to_string()
        })
    }

    // Prefer the two stable IDs. Some relays initially send only output_index,
    // and the final output array may reorder items. Use a position only when it
    // identifies a single compatible slot. Never guess between parallel calls.
    fn slot(
        &mut self,
        item_id: Option<&str>,
        call_id: Option<&str>,
        output_index: Option<u64>,
        full_item: bool,
    ) -> Option<&mut ResponseInProgressCall> {
        let mut exact = self
            .calls
            .iter()
            .enumerate()
            .filter(|(_, c)| item_id == Some(&c.item_id) || call_id == Some(&c.call_id));
        let compatible = |c: &ResponseInProgressCall| {
            item_id.is_none_or(|id| c.item_id.is_empty() || c.item_id == id)
                && call_id.is_none_or(|id| c.call_id.is_empty() || c.call_id == id)
        };
        let index = if let Some((i, matched)) = exact.next() {
            if !compatible(matched) {
                return None;
            }
            if let Some((j, other)) = exact.next() {
                // A relay can send the name under an item ID and then stream
                // arguments under only a call ID. Only an authoritative named
                // snapshot linking both halves may reconcile them. Never splice
                // fragments or shift the indexes of unrelated parallel calls.
                if !full_item
                    || !compatible(other)
                    || exact.next().is_some()
                    || matched.item_id.is_empty() == other.item_id.is_empty()
                    || matched.call_id.is_empty() == other.call_id.is_empty()
                {
                    return None;
                }
                let (keep, discard) = if matched.name.is_empty()
                    || (!other.name.is_empty() && !other.call_id.is_empty())
                {
                    (j, i)
                } else {
                    (i, j)
                };
                self.calls[discard] = ResponseInProgressCall::default();
                Some(keep)
            } else {
                Some(i)
            }
        } else if let Some(position) = output_index {
            let mut candidates = self
                .calls
                .iter()
                .enumerate()
                .filter(|(_, c)| c.output_index == Some(position) && compatible(c));
            let index = candidates.next().map(|(i, _)| i);
            if candidates.next().is_some() {
                return None;
            }
            index
        } else if item_id.is_some() || call_id.is_some() {
            None
        } else {
            return None;
        };
        let index = match index {
            Some(i) => i,
            None if self.calls.len() < 256 => {
                self.calls.push(ResponseInProgressCall::default());
                self.calls.len() - 1
            }
            None => return None,
        };
        let call = &mut self.calls[index];
        if let Some(id) = item_id {
            id.clone_into(&mut call.item_id);
        }
        if let Some(id) = call_id {
            id.clone_into(&mut call.call_id);
        }
        call.output_index = output_index.or(call.output_index);
        Some(call)
    }

    fn absorb(&mut self, event: &serde_json::Value, position: Option<u64>) {
        let item = event.get("item").unwrap_or(event);
        let item_id = match item.get("type").and_then(|v| v.as_str()) {
            Some("function_call") => tool_id(item, "id").or_else(|| tool_id(event, "item_id")),
            Some(
                "response.function_call_arguments.delta" | "response.function_call_arguments.done",
            ) => tool_id(event, "item_id"),
            _ => return,
        };
        let call_id = tool_id(item, "call_id").or_else(|| tool_id(event, "call_id"));
        let output_index = event
            .get("output_index")
            .and_then(|v| v.as_u64())
            .or(position);
        let full_item = item["type"] == "function_call"
            && tool_id(item, "name").is_some()
            && item
                .get("arguments")
                .is_some_and(|v| v.is_object() || v.as_str().is_some_and(|s| !s.trim().is_empty()));
        let Some(call) = self.slot(item_id, call_id, output_index, full_item) else {
            return;
        };
        if let Some(name) = item
            .get("name")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        {
            name.clone_into(&mut call.name);
        }
        if let Some(delta) = item.get("delta").and_then(|v| v.as_str()) {
            call.arguments.push_str(delta);
        } else if let Some(value) = item.get("arguments") {
            apply_argument_snapshot(&mut call.arguments, &mut call.progress, value);
        }
    }

    fn finish(&mut self) -> Vec<ProviderToolCall> {
        let mut calls: Vec<_> = std::mem::take(&mut self.calls)
            .into_iter()
            .enumerate()
            .filter(|(_, call)| !call.call_id.is_empty() && !call.name.is_empty())
            .map(|(index, mut call)| {
                if let Some(event) =
                    call.progress
                        .update(index, &call.call_id, &call.name, &call.arguments)
                {
                    self.final_previews.push(event);
                }
                (
                    call.output_index,
                    ProviderToolCall {
                        id: call.call_id,
                        name: call.name,
                        arguments: call.arguments,
                    },
                )
            })
            .collect();
        calls.sort_by_key(|(index, _)| *index);
        calls.into_iter().map(|(_, call)| call).collect()
    }
}

fn response_text_from(response: &serde_json::Value) -> String {
    if let Some(text) = response.get("output_text").and_then(|v| v.as_str()) {
        if !text.is_empty() {
            return text.to_string();
        }
    }
    response
        .get("output")
        .and_then(|v| v.as_array())
        .into_iter()
        .flatten()
        .filter(|item| item.get("type").and_then(|v| v.as_str()) == Some("message"))
        .flat_map(|item| {
            item.get("content")
                .and_then(|v| v.as_array())
                .into_iter()
                .flatten()
        })
        .filter_map(|part| match part.get("type").and_then(|v| v.as_str()) {
            Some("output_text") => part.get("text").and_then(|v| v.as_str()),
            Some("refusal") => part.get("refusal").and_then(|v| v.as_str()),
            _ => None,
        })
        .collect::<String>()
}

fn response_usage(response: &serde_json::Value) -> serde_json::Value {
    response
        .get("usage")
        .cloned()
        .unwrap_or(serde_json::Value::Null)
}

fn response_finish_reason(response: &serde_json::Value) -> crate::providers::traits::FinishReason {
    if response
        .pointer("/incomplete_details/reason")
        .and_then(|v| v.as_str())
        == Some("max_output_tokens")
    {
        crate::providers::traits::FinishReason::Length
    } else {
        crate::providers::traits::FinishReason::Incomplete
    }
}

fn parse_response_data_line(
    line: &[u8],
    input_tokens: &mut Option<u64>,
    output_tokens: &mut Option<u64>,
    reasoning_tokens: &mut Option<u64>,
    cached_input_tokens: &mut Option<u64>,
    tools: &mut ResponseToolCallAssembler,
    saw_text_delta: &mut bool,
) -> LineOutcomes {
    let mut out = LineOutcomes::default();
    if !line.starts_with(b"data:") {
        return out;
    }
    let data = trim_leading_spaces(&line[b"data:".len()..]);
    if data == b"[DONE]" {
        // Responses requires a semantic terminal event; the transport marker
        // alone does not prove that the response completed.
        out.push(LineOutcome::Finish(
            crate::providers::traits::FinishReason::Incomplete,
        ));
        out.push(LineOutcome::Done);
        return out;
    }
    let Ok(event) = serde_json::from_slice::<serde_json::Value>(data) else {
        return out;
    };
    let event_type = event
        .get("type")
        .and_then(|v| v.as_str())
        .unwrap_or_default();
    let response = event.get("response").unwrap_or(&event);
    let usage = response_usage(response);
    if let Some(value) = usage.get("input_tokens").and_then(|v| v.as_u64()) {
        *input_tokens = Some(value);
    }
    if let Some(value) = usage.get("output_tokens").and_then(|v| v.as_u64()) {
        *output_tokens = Some(value);
    }
    if let Some(value) = usage
        .pointer("/output_tokens_details/reasoning_tokens")
        .and_then(|v| v.as_u64())
    {
        *reasoning_tokens = Some(value);
    }
    if let Some(value) = usage
        .pointer("/input_tokens_details/cached_tokens")
        .and_then(|v| v.as_u64())
    {
        *cached_input_tokens = Some(value);
    }

    match event_type {
        "response.output_text.delta" | "response.refusal.delta" => {
            if let Some(delta) = event
                .get("delta")
                .and_then(|v| v.as_str())
                .filter(|v| !v.is_empty())
            {
                *saw_text_delta = true;
                out.push(LineOutcome::Delta(delta.to_string()));
            }
        }
        // Some relays use the generic content part channel for both output
        // and summaries. A summary must never mark the actual answer as seen.
        "response.content_part.delta" | "response.content_part.done" => {
            let snapshot = event_type.ends_with(".done");
            let part = &event[if snapshot { "part" } else { "delta" }];
            if let Some(text) = part["text"].as_str().filter(|s| !s.is_empty()) {
                match part["type"].as_str() {
                    Some("summary_text") => {
                        if let Some(delta) = tools.reasoning_text(&event, text, snapshot) {
                            out.push(LineOutcome::PublicSummary(delta));
                        }
                    }
                    Some("output_text" | "text" | "refusal") | None
                        if !snapshot || !*saw_text_delta =>
                    {
                        *saw_text_delta = true;
                        out.push(LineOutcome::Delta(text.to_string()));
                    }
                    _ => {}
                }
            }
        }
        "response.reasoning_summary_text.delta" | "response.reasoning_summary_text.done" => {
            let snapshot = event_type.ends_with(".done");
            if let Some(text) = event
                .get(if snapshot { "text" } else { "delta" })
                .and_then(|v| v.as_str())
            {
                if let Some(delta) = tools.reasoning_text(&event, text, snapshot) {
                    out.push(LineOutcome::PublicSummary(delta));
                }
            }
        }
        "response.reasoning_summary_part.added" | "response.reasoning_summary_part.done" => {
            if let Some(text) = event.pointer("/part/text").and_then(|v| v.as_str()) {
                if let Some(delta) = tools.reasoning_text(&event, text, true) {
                    out.push(LineOutcome::PublicSummary(delta));
                }
            }
        }
        "response.output_item.added" | "response.output_item.done"
            if event.pointer("/item/type").and_then(|v| v.as_str()) == Some("reasoning") =>
        {
            // An empty item can precede the first summary token by several seconds.
            // Only explicitly public summary parts are displayable.
            if event_type.ends_with(".added") {
                out.push(LineOutcome::ThinkingStarted);
            }
            if let Some(parts) = event.pointer("/item/summary").and_then(|v| v.as_array()) {
                for (index, part) in parts.iter().enumerate() {
                    if part["type"] != "summary_text" {
                        continue;
                    }
                    if let Some(text) = part["text"].as_str() {
                        let key = serde_json::json!({"item_id":event["item"]["id"], "output_index":event["output_index"], "summary_index":index});
                        if let Some(delta) = tools.reasoning_text(&key, text, true) {
                            out.push(LineOutcome::PublicSummary(delta));
                        }
                    }
                }
            }
        }
        "response.output_item.added"
        | "response.output_item.done"
        | "response.function_call_arguments.delta"
        | "response.function_call_arguments.done" => {
            tools.absorb(&event, None);
        }
        "response.completed" | "response.incomplete" | "response.done" => {
            let completed = event_type == "response.completed"
                || (event_type == "response.done"
                    && response.get("status").and_then(|v| v.as_str()) == Some("completed"));
            let terminal_reason = if completed {
                crate::providers::traits::FinishReason::Stop
            } else {
                response_finish_reason(response)
            };
            if !*saw_text_delta {
                let text = response_text_from(response);
                if !text.is_empty() {
                    out.push(LineOutcome::Delta(text));
                }
            }
            // Completed output items are authoritative and avoid executing
            // partial JSON arguments after a length-limited response.
            if let Some(items) = response.get("output").and_then(|v| v.as_array()) {
                for (index, item) in items.iter().enumerate() {
                    if completed || item.get("status").and_then(|v| v.as_str()) == Some("completed")
                    {
                        tools.absorb(item, Some(index as u64));
                    }
                }
            }
            if completed {
                let calls = tools.finish();
                if !calls.is_empty() {
                    out.push(LineOutcome::ToolCalls(calls));
                }
            }
            out.push(LineOutcome::Finish(terminal_reason));
            out.push(LineOutcome::Done);
        }
        "response.failed" | "error" => out.push(LineOutcome::Error),
        _ => {}
    }
    out
}

/// Parse one complete SSE `data:` line into a [`LineOutcomes`] batch. Pure and
/// testable. Handles `data:`/`data: `, `[DONE]`, reasoning `delta` ("thinking"),
/// final content `delta`s, and incoming function `tool_calls`.
///
/// Every recognized output field in a chunk is preserved: reasoning → `ThinkingStarted`,
/// content → `Delta`, tool-call fragments → assembled, and the finish reason is
/// surfaced. A single chunk carrying both a reasoning tail and the first answer
/// token therefore yields BOTH a ThinkingStarted and a Delta (in order), instead of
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
        let calls = tools.finish_calls();
        if !calls.is_empty() {
            out.push(LineOutcome::ToolCalls(calls));
        }
        out.push(LineOutcome::Done);
        return out;
    }
    // A single line is complete UTF-8; parse the chunk JSON.
    let Ok(parsed) = serde_json::from_slice::<serde_json::Value>(data) else {
        return out;
    };
    if parsed.get("error").is_some_and(|error| !error.is_null()) {
        out.push(LineOutcome::Error);
        return out;
    }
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
    // Only explicitly public fields qualify. Some relays send a typed summary
    // alongside private text/encrypted details and answer deltas in one frame.
    if let Some(d) = delta {
        if let Some(text) = d
            .get("reasoning_summary")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .or_else(|| d.get("summary_text").and_then(|v| v.as_str()))
            .filter(|s| !s.is_empty())
            .or_else(|| d.pointer("/reasoning/summary").and_then(|v| v.as_str()))
            .filter(|s| !s.is_empty())
        {
            out.push(LineOutcome::PublicSummary(text.to_owned()));
        } else if let Some(parts) = d["reasoning_summary"]
            .as_array()
            .or_else(|| d.pointer("/reasoning/summary").and_then(|v| v.as_array()))
        {
            for part in parts.iter().filter(|v| v["type"] == "summary_text") {
                if let Some(text) = part["text"].as_str().filter(|s| !s.is_empty()) {
                    out.push(LineOutcome::PublicSummary(text.to_owned()));
                }
            }
        } else if let Some(details) = d.get("reasoning_details").and_then(|v| v.as_array()) {
            for detail in details.iter().filter(|v| v["type"] == "reasoning.summary") {
                if let Some(text) = detail["summary"].as_str().filter(|s| !s.is_empty()) {
                    out.push(LineOutcome::PublicSummary(text.to_owned()));
                }
            }
        }
    }
    if let Some(t) = delta.and_then(|d| {
        d.get("reasoning_content")
            .or_else(|| d.get("reasoning"))
            .and_then(|v| v.as_str())
    }) {
        if !t.trim().is_empty() {
            out.push(LineOutcome::ThinkingStarted);
        }
    }
    // Streaming tool calls: accumulate argument fragments; emit only when the
    // provider signals the call(s) are complete via `finish_reason="tool_calls"`
    // (or `"stop"` / `[DONE]`). Also accept `choices[0].message.tool_calls`
    // (non-delta relays) and legacy `delta.function_call`.
    if let Some(calls) = delta
        .and_then(|d| d.get("tool_calls"))
        .and_then(|v| v.as_array())
    {
        for entry in calls {
            tools.absorb(entry);
        }
    } else if let Some(call) = delta.and_then(|d| d.get("tool_call")) {
        tools.absorb(call);
    } else if let Some(fc) = delta.and_then(|d| d.get("function_call")) {
        // A legacy function call is always a single slot, even for split names.
        tools.absorb(&serde_json::json!({ "index": 0, "function": fc }));
    }
    if let Some(calls) = parsed
        .pointer("/choices/0/message/tool_calls")
        .and_then(|v| v.as_array())
    {
        for (index, entry) in calls.iter().enumerate() {
            tools.absorb_part(entry, Some(index));
        }
    } else if let Some(call) = parsed.pointer("/choices/0/message/function_call") {
        tools.absorb_part(call, Some(0));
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
    if finish_reason
        .is_some_and(|reason| !matches!(reason, "stop" | "length" | "tool_calls" | "function_call"))
    {
        // Policy/provider failures are errors, not successful stops or endlessly
        // recoverable token truncations (e.g. content_filter).
        out.push(LineOutcome::Error);
        return out;
    }
    if matches!(finish_reason, Some("tool_calls" | "function_call")) {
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
        anyhow::Error::new(crate::providers::traits::ProviderHttpError {
            status: status.as_u16(),
            message: reason,
        })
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

/// Flatten an error's full `source()` chain into one line. reqwest's top-level
/// Display for body failures is a generic "error decoding response body"; the
/// actual cause lives further down the chain and is otherwise never logged.
fn error_chain(e: &dyn std::error::Error) -> String {
    let mut chain = e.to_string();
    let mut src = e.source();
    while let Some(link) = src {
        let link_str = link.to_string();
        if !chain.contains(&link_str) {
            chain.push_str(" <- ");
            chain.push_str(&link_str);
        }
        src = link.source();
    }
    chain
}

/// Strip anything that could look like a credential from an upstream error body.
/// We never forward the raw upstream body wholesale; we return a bounded excerpt.
/// If the body looks like it may embed credentials, redact those patterns rather
/// than dropping the whole body — an admin diagnosing a 403 needs the upstream
/// detail (e.g. "user agent not allowed", "missing header X-Org") instead of a
/// generic "no detail".
fn sanitize_body(body: &str) -> Option<String> {
    let trimmed = body.trim().trim_end_matches('\n');
    if trimmed.is_empty() {
        return None;
    }
    // Redact obvious credential patterns so they never leak into errors.
    let mut redacted = trimmed.replace("Bearer ", "Bearer <redacted>");

    // Redact `name=value` / `name:value` assignments for known secret field
    // names. The value is whatever follows up to a delimiter (space, comma,
    // quote, brace, newline); a value of 6+ characters is treated as a secret
    // and replaced. This keeps surrounding prose (e.g. "user agent rejected")
    // intact so the admin sees the real reason, not "no detail".
    const SECRET_FIELDS: &[&str] = &[
        "api_key",
        "apikey",
        "api-key",
        "key",
        "token",
        "secret",
        "password",
        "authorization",
    ];
    for field in SECRET_FIELDS {
        let mut out = String::with_capacity(redacted.len());
        let mut rest = redacted.as_str();
        while let Some(pos) = rest.to_ascii_lowercase().find(&field.to_ascii_lowercase()) {
            out.push_str(&rest[..pos]);
            let after = &rest[pos + field.len()..];
            // Skip whitespace/quote between the field name and the separator.
            let (skip, after_sep) = skip_ws_quotes(after);
            let sep = after_sep.chars().next();
            match sep {
                Some('=') | Some(':') => {
                    let (_, value_rest) = skip_ws_quotes(&after_sep[1..]);
                    let value_end = value_rest
                        .char_indices()
                        .take_while(|(_, ch)| {
                            !matches!(*ch, ',' | '}' | ']' | '"' | '\'' | '\n' | '\r' | ' ')
                        })
                        .map(|(i, ch)| i + ch.len_utf8())
                        .last()
                        .unwrap_or(0);
                    let value = &value_rest[..value_end];
                    if value.chars().count() >= 6 {
                        out.push_str(field);
                        out.push_str(&rest[pos + field.len()..pos + field.len() + skip]);
                        out.push_str(&after_sep[..1]); // the separator
                        out.push_str("<redacted>");
                        rest = &value_rest[value_end..];
                    } else {
                        out.push_str(&rest[..pos + field.len()]);
                        rest = after;
                    }
                }
                _ => {
                    out.push_str(&rest[..pos + field.len()]);
                    rest = after;
                }
            }
        }
        out.push_str(rest);
        redacted = out;
    }

    // Redact any remaining `sk-`-prefixed token (a bare API key echoed in a JSON
    // body), but leave ordinary words alone.
    let mut cleaned = String::with_capacity(redacted.len());
    let mut rest = redacted.as_str();
    while let Some(pos) = rest.find("sk-") {
        cleaned.push_str(&rest[..pos]);
        let tail = &rest[pos..];
        let token_end = tail
            .char_indices()
            .take_while(|(_, ch)| ch.is_ascii_alphanumeric() || *ch == '-' || *ch == '_')
            .map(|(i, ch)| i + ch.len_utf8())
            .last()
            .unwrap_or(3);
        cleaned.push_str(if token_end >= 6 {
            "<redacted>"
        } else {
            &tail[..token_end]
        });
        rest = &tail[token_end..];
    }
    cleaned.push_str(rest);

    // Bound length: upstream bodies are usually short JSON/prose; keep the first
    // 300 chars so the real reason is visible without flooding logs.
    let bounded: String = cleaned.chars().take(300).collect();
    Some(bounded.trim().to_string())
}

/// Skip leading whitespace and quote characters; return (skipped_len, rest).
fn skip_ws_quotes(s: &str) -> (usize, &str) {
    let mut idx = 0;
    for ch in s.chars() {
        if ch == ' ' || ch == '\t' || ch == '"' || ch == '\'' {
            idx += ch.len_utf8();
        } else {
            break;
        }
    }
    (idx, &s[idx..])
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
        let mut cached = None;
        parse_data_line(line, out_tok, &mut reasoning, &mut cached, asm).events
    }

    #[test]
    fn artifact_progress_starts_at_the_tool_name_and_waits_for_real_line_counts() {
        let mut chat = ToolCallAssembler::default();
        let mut responses = ResponseToolCallAssembler::default();
        chat.absorb(
            &serde_json::json!({"index":0,"function":{"name":"read_document","arguments":"{}"}}),
        );
        responses.absorb(
            &serde_json::json!({"type":"function_call","id":"a","name":"edit_artifact_section"}),
            Some(0),
        );
        let c = &mut responses.calls[0];
        assert!(matches!(
            c.progress.update(0, "test", &c.name, &c.arguments),
            Some(StreamEvent::ToolProgress {
                file: None,
                lines: None,
                ..
            })
        ));
        assert!(c
            .progress
            .update(0, "test", &c.name, &c.arguments)
            .is_none());
        responses.absorb(&serde_json::json!({"type":"response.function_call_arguments.delta","item_id":"a","delta":r#"{"name":"a.md","replace":"one\ntwo"#}), None);
        let c = &mut responses.calls[0];
        assert!(matches!(
            c.progress.update(0, "test", &c.name, &c.arguments),
            Some(StreamEvent::ToolProgress { lines: Some(2), .. })
        ));
        chat.absorb(
            &serde_json::json!({"index":1,"function":{"name":"create_artifact","arguments":"{"}}),
        );
        let c = &mut chat.calls[1];
        assert!(matches!(
            c.progress.update(1, "test", &c.name, &c.arguments),
            Some(StreamEvent::ToolProgress {
                index: 1,
                lines: None,
                ..
            })
        ));
        assert_eq!(chat.calls[1].arguments, "{");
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
        assert!(matches!(&ev[0], LineOutcome::ThinkingStarted));
        assert!(matches!(&ev[1], LineOutcome::Delta(d) if d == "Answer"));

        // The `reasoning` alias behaves the same.
        let ev = parse(
            br#"data: {"choices":[{"delta":{"reasoning":"r","content":"A"}}]}"#,
            &mut tokens,
            &mut asm,
        );
        assert_eq!(ev.len(), 2);
        assert!(matches!(&ev[0], LineOutcome::ThinkingStarted));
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
        assert!(matches!(ev.remove(0), LineOutcome::ThinkingStarted));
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
    fn tool_calls_flushed_on_done_without_finish_reason() {
        let mut tokens = None;
        let mut asm = ToolCallAssembler::default();
        let _ = parse(
            br#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_done","function":{"name":"activate_capabilities","arguments":"{\"groups\":[\"artifacts\"]}"}}]}}]}"#,
            &mut tokens,
            &mut asm,
        );
        let ev = parse(b"data: [DONE]", &mut tokens, &mut asm);
        let calls = ev.iter().find_map(|e| match e {
            LineOutcome::ToolCalls(c) => Some(c.clone()),
            _ => None,
        });
        let calls = calls.expect("complete tool call must flush on [DONE]");
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].name, "activate_capabilities");
        assert!(ev.iter().any(|e| matches!(e, LineOutcome::Done)));
    }

    #[test]
    fn gemini_style_tool_calls_without_index_or_id_are_preserved() {
        // Gemini OpenAI-compat relays frequently omit `index` and/or `id` on
        // `delta.tool_calls` entries. Both must still assemble and emit cleanly.
        let mut tokens = None;
        let mut asm = ToolCallAssembler::default();
        let _ = parse(
            br#"data: {"choices":[{"delta":{"tool_calls":[{"type":"function","function":{"name":"activate_capabilities","arguments":"{\"groups\":[\"artifacts\"]}"}}]}}]}"#,
            &mut tokens,
            &mut asm,
        );
        let ev = parse(
            br#"data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}"#,
            &mut tokens,
            &mut asm,
        );
        let calls = ev.iter().find_map(|e| match e {
            LineOutcome::ToolCalls(c) => Some(c.clone()),
            _ => None,
        });
        let calls = calls.expect("tool call without index/id must not be dropped");
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].name, "activate_capabilities");
        assert_eq!(calls[0].arguments, r#"{"groups":["artifacts"]}"#);
        assert!(!calls[0].id.is_empty());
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
            ev.iter().any(|e| matches!(e, LineOutcome::ThinkingStarted)),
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
            public_progress: true,
            model: "logfare/auto".into(),
            max_output_tokens: None,
            think_more: false,
            reasoning_effort: None,
            tools: None,
            messages: vec![ChatMessage::new(ChatRole::User, "Hello")],
        }
    }

    #[test]
    fn sends_the_selected_model_not_the_endpoint_default() {
        let p = provider("http://127.0.0.1:1");
        let mut req = sample_request();
        req.model = "logfare/kimi-k3.1-pro".into();
        assert_eq!(p.upstream_model(&req), "kimi-k3.1-pro");
        // The upstream API expects the bare model name.
        req.model = "logfare/auto".into();
        assert_eq!(p.upstream_model(&req), "auto");
    }

    #[test]
    fn chat_body_preserves_explicit_output_limit_and_permanent_rejection_type() {
        let p = provider("http://127.0.0.1:1");
        let mut request = sample_request();
        request.max_output_tokens = Some(2048);
        assert_eq!(p.body(&request, true)["max_tokens"], 2048);
        for status in [
            StatusCode::BAD_REQUEST,
            StatusCode::UNAUTHORIZED,
            StatusCode::PAYLOAD_TOO_LARGE,
        ] {
            let error = p.http_error(status, "invalid request");
            assert!(!crate::providers::traits::retryable_provider_error(&error));
        }
        assert!(crate::providers::traits::retryable_provider_error(
            &p.http_error(StatusCode::TOO_MANY_REQUESTS, "busy")
        ));
        assert!(crate::providers::traits::retryable_provider_error(
            &p.http_error(StatusCode::SERVICE_UNAVAILABLE, "busy")
        ));
    }

    #[test]
    fn responses_body_maps_history_tools_images_and_reasoning() {
        let p = OpenAiCompatProvider::from_endpoint(EndpointConfig {
            chat_protocol: ChatProtocol::Responses,
            ..EndpointConfig::new("wire", "key", "https://example.test/v1")
        });
        let mut user = ChatMessage::new(ChatRole::User, "What is in this picture?");
        user.images.push("data:image/png;base64,AAAA".into());
        let mut assistant = ChatMessage::new(ChatRole::Assistant, "I will calculate that.");
        assistant.tool_calls = Some(vec![ProviderToolCall {
            id: "call-1".into(),
            name: "calculator".into(),
            arguments: "{\"expression\":\"2+2\"}".into(),
        }]);
        let mut tool = ChatMessage::new(ChatRole::Tool, "4");
        tool.tool_call_id = Some("call-1".into());
        let request = ChatRequest {
            public_progress: true,
            model: "wire/model-x".into(),
            messages: vec![
                ChatMessage::new(ChatRole::System, "Be concise."),
                user,
                assistant,
                tool,
            ],
            max_output_tokens: Some(2048),
            think_more: false,
            reasoning_effort: Some("max".into()),
            tools: Some(vec![ToolSpec {
                name: "calculator".into(),
                description: "Compute".into(),
                parameters: serde_json::json!({"type":"object"}),
            }]),
        };
        let body = p.body(&request, true);
        assert_eq!(body["model"], "model-x");
        assert_eq!(body["stream"], true);
        assert_eq!(body["store"], false);
        assert_eq!(body["input"][0]["role"], "system");
        assert_eq!(body["input"][1]["content"][1]["type"], "input_image");
        assert_eq!(body["input"][2]["role"], "assistant");
        assert_eq!(body["input"][3]["type"], "function_call");
        assert_eq!(body["input"][3]["call_id"], "call-1");
        assert_eq!(body["input"][4]["type"], "function_call_output");
        assert_eq!(body["input"][4]["output"], "4");
        assert_eq!(body["tools"][0]["name"], "calculator");
        assert_eq!(body["reasoning"]["effort"], "max");
        assert_eq!(body["reasoning"]["summary"], "auto");
        assert!(p
            .body(&request, false)
            .pointer("/reasoning/summary")
            .is_none());
        let mut no_tools = request.clone();
        no_tools.tools = None;
        no_tools.reasoning_effort = None;
        assert_eq!(p.body(&no_tools, true)["reasoning"]["summary"], "auto");
        no_tools.public_progress = false;
        assert!(p
            .body(&no_tools, true)
            .pointer("/reasoning/summary")
            .is_none());
        let mut disabled = request.clone();
        disabled.reasoning_effort = Some("none".into());
        assert!(p
            .body(&disabled, true)
            .pointer("/reasoning/summary")
            .is_none());
        assert_eq!(body["max_output_tokens"], 2048);
        assert_eq!(p.operation_url("chat"), "https://example.test/v1/responses");
        assert_eq!(
            p.operation_url("vision"),
            "https://example.test/v1/responses"
        );
    }

    #[test]
    fn summary_fallback_requires_an_explicit_parameter_rejection() {
        assert!(rejects_summary(
            StatusCode::BAD_REQUEST,
            "Unsupported parameter: reasoning.summary"
        ));
        assert!(rejects_summary(
            StatusCode::UNPROCESSABLE_ENTITY,
            "{\"loc\":[\"reasoning\",\"summary\"],\"type\":\"extra_forbidden\"}"
        ));
        assert!(!rejects_summary(
            StatusCode::BAD_REQUEST,
            "Unsupported reasoning effort"
        ));
        assert!(!rejects_summary(
            StatusCode::UNAUTHORIZED,
            "summary not allowed"
        ));
        assert!(!rejects_summary(
            StatusCode::INTERNAL_SERVER_ERROR,
            "summary not available"
        ));
    }

    #[test]
    fn chat_public_summary_is_allowlisted_and_preserves_sibling_answer() {
        let mut tools = ToolCallAssembler::default();
        for payload in [
            r#"{"reasoning_summary":"Checking dates","reasoning_content":"private"}"#,
            r#"{"reasoning":{"text":"private","summary":"Checking dates"}}"#,
            r#"{"reasoning_summary":[{"type":"reasoning_text","text":"private"},{"type":"summary_text","text":"Checking dates"}]}"#,
            r#"{"summary_text":"Checking dates","reasoning":"private"}"#,
            r#"{"reasoning_details":[{"type":"reasoning.text","text":"private"},{"type":"reasoning.summary","summary":"Checking dates"}]}"#,
        ] {
            let mut delta: serde_json::Value = serde_json::from_str(payload).unwrap();
            delta["content"] = serde_json::json!("Answer");
            let data = serde_json::json!({"choices":[{"delta":delta}]});
            let events = parse_data_line(
                format!("data: {data}").as_bytes(),
                &mut None,
                &mut None,
                &mut None,
                &mut tools,
            )
            .events;
            let public = events
                .iter()
                .filter_map(|e| match e {
                    LineOutcome::PublicSummary(t) | LineOutcome::Delta(t) => Some(t.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>();
            assert_eq!(public, ["Checking dates", "Answer"]);
        }
    }

    #[tokio::test]
    async fn responses_retries_without_unsupported_summary_and_still_streams_focus() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let app = Router::new().route(
            "/responses",
            post(move |Json(body): Json<serde_json::Value>| {
                let tx = tx.clone();
                async move {
                    let requested = body.pointer("/reasoning/summary").is_some();
                    tx.send(body).unwrap();
                    if requested {
                        return (axum::http::StatusCode::BAD_REQUEST, "Unsupported field: reasoning.summary");
                    }
                    (axum::http::StatusCode::OK, concat!(
                        "data: {\"type\":\"response.output_text.delta\",\"delta\":\"[[focus:Checking routes]]\\nAnswer\"}\n\n",
                        "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"output\":[]}}\n\n"
                    ))
                }
            }),
        );
        let base = start_server(app).await;
        let p = OpenAiCompatProvider::from_endpoint(EndpointConfig {
            chat_protocol: ChatProtocol::Responses,
            ..EndpointConfig::new("wire", "key", base)
        });
        let mut req = sample_request();
        req.messages
            .insert(0, ChatMessage::new(ChatRole::System, "Be concise."));
        req.reasoning_effort = Some("medium".into());
        req.tools = Some(vec![ToolSpec {
            name: "calculator".into(),
            description: "Compute".into(),
            parameters: serde_json::json!({"type": "object"}),
        }]);
        let (_tx, cancel) = watch::channel(false);
        let events = p
            .stream(req, cancel)
            .await
            .unwrap()
            .collect::<Vec<_>>()
            .await;
        let mut first = rx.try_recv().unwrap();
        assert_eq!(first["reasoning"]["summary"], "auto");
        first["reasoning"]
            .as_object_mut()
            .unwrap()
            .remove("summary");
        assert_eq!(first, rx.try_recv().unwrap());
        assert!(rx.try_recv().is_err());
        assert!(
            matches!(events.as_slice(), [Ok(StreamEvent::Thinking(t)), Ok(StreamEvent::Delta(d)), Ok(StreamEvent::Done { .. })] if t == "Checking routes" && d == "Answer")
        );
    }

    #[test]
    fn responses_stream_events_assemble_tool_calls_and_usage() {
        let mut input = None;
        let mut output = None;
        let mut reasoning = None;
        let mut cached = None;
        let mut tools = ResponseToolCallAssembler::default();
        let mut saw_text = false;
        let parse = |line: &[u8],
                     input: &mut Option<u64>,
                     output: &mut Option<u64>,
                     reasoning: &mut Option<u64>,
                     cached: &mut Option<u64>,
                     tools: &mut ResponseToolCallAssembler,
                     saw_text: &mut bool| {
            parse_response_data_line(line, input, output, reasoning, cached, tools, saw_text).events
        };

        let text = parse(
            br#"data: {"type":"response.output_text.delta","delta":"Ready."}"#,
            &mut input,
            &mut output,
            &mut reasoning,
            &mut cached,
            &mut tools,
            &mut saw_text,
        );
        assert!(matches!(&text[0], LineOutcome::Delta(value) if value == "Ready."));
        let thought = parse(br#"data: {"type":"response.reasoning_summary_text.delta","delta":"Checking the result."}"#, &mut input, &mut output, &mut reasoning, &mut cached, &mut tools, &mut saw_text);
        assert!(
            matches!(&thought[0], LineOutcome::PublicSummary(value) if value == "Checking the result.")
        );
        parse(br#"data: {"type":"response.output_item.added","output_index":1,"item":{"id":"fc_item_1","type":"function_call","call_id":"call_1","name":"calculator","arguments":""}}"#, &mut input, &mut output, &mut reasoning, &mut cached, &mut tools, &mut saw_text);
        parse(br#"data: {"type":"response.function_call_arguments.delta","item_id":"fc_item_1","delta":"{\"expression\":"}"#, &mut input, &mut output, &mut reasoning, &mut cached, &mut tools, &mut saw_text);
        parse(br#"data: {"type":"response.function_call_arguments.delta","item_id":"fc_item_1","delta":"\"2+2\"}"}"#, &mut input, &mut output, &mut reasoning, &mut cached, &mut tools, &mut saw_text);
        let completed = parse(br#"data: {"type":"response.completed","response":{"usage":{"input_tokens":12,"output_tokens":7,"input_tokens_details":{"cached_tokens":3},"output_tokens_details":{"reasoning_tokens":2}},"output":[{"id":"fc_item_1","type":"function_call","call_id":"call_1","name":"calculator","arguments":"{\"expression\":\"2+2\"}"}]}}"#, &mut input, &mut output, &mut reasoning, &mut cached, &mut tools, &mut saw_text);
        let call = completed
            .iter()
            .find_map(|event| {
                if let LineOutcome::ToolCalls(calls) = event {
                    calls.first()
                } else {
                    None
                }
            })
            .unwrap();
        assert_eq!(call.id, "call_1");
        assert_eq!(call.name, "calculator");
        assert_eq!(call.arguments, "{\"expression\":\"2+2\"}");
        assert!(completed.iter().any(|event| matches!(
            event,
            LineOutcome::Finish(crate::providers::traits::FinishReason::Stop)
        )));
        let call_only_finish = parse_response_data_line(
            br#"data: {"type":"response.completed","response":{"output":[{"id":"fc_item","type":"function_call","call_id":"call_2","name":"calculator","arguments":"{}"}]}}"#,
            &mut input, &mut output, &mut reasoning, &mut cached, &mut tools, &mut saw_text,
        ).events;
        assert!(
            call_only_finish.iter().any(|event| matches!(
                event,
                LineOutcome::Finish(crate::providers::traits::FinishReason::Stop)
            )),
            "completed tool-call response is still a completed endpoint response"
        );
        assert!(completed
            .iter()
            .any(|event| matches!(event, LineOutcome::Done)));
        assert_eq!(input, Some(12));
        assert_eq!(output, Some(7));
        assert_eq!(reasoning, Some(2));
        assert_eq!(cached, Some(3));
    }

    #[test]
    fn responses_thinking_parts_are_separated_and_done_snapshots_do_not_repeat() {
        let mut tools = ResponseToolCallAssembler::default();
        let mut input = None;
        let mut output = None;
        let mut reasoning = None;
        let mut cached = None;
        let mut saw_text = false;
        let mut summary = String::new();
        for event in [
            serde_json::json!({ "type": "response.content_part.delta", "item_id":"r0", "delta":{"type":"reasoning_text","text":"private"} }),
            serde_json::json!({ "type": "response.content_part.delta", "item_id":"r0", "delta":{"type":"summary_text","text":"**Checking"} }),
            serde_json::json!({ "type": "response.output_item.added", "item": {"type":"reasoning","id":"r0","summary":[{"type":"summary_text","text":"**Checking files**"},{"type":"reasoning_text","text":"private"}]} }),
            serde_json::json!({ "type": "response.output_item.done", "item": {"type":"reasoning","id":"r0","summary":[{"type":"summary_text","text":"**Checking files**"}]} }),
            serde_json::json!({ "type": "response.reasoning_summary_text.delta", "item_id": "r1", "summary_index": 0, "delta": "**Preparing frontend review**" }),
            serde_json::json!({ "type": "response.reasoning_summary_text.done", "item_id": "r1", "summary_index": 0, "text": "**Preparing frontend review**" }),
            serde_json::json!({ "type": "response.reasoning_summary_text.delta", "item_id": "r1", "summary_index": 1, "delta": "**Capturing command" }),
            serde_json::json!({ "type": "response.reasoning_summary_text.delta", "item_id": "r1", "summary_index": 1, "delta": " output**" }),
            serde_json::json!({ "type": "response.reasoning_summary_part.done", "item_id": "r1", "summary_index": 1, "part": { "type": "summary_text", "text": "**Capturing command output**" } }),
            serde_json::json!({ "type": "response.reasoning_summary_part.done", "item_id": "r2", "summary_index": 0, "part": { "type": "summary_text", "text": "**Checking the result**" } }),
        ] {
            for outcome in parse_response_data_line(
                format!("data: {event}").as_bytes(),
                &mut input,
                &mut output,
                &mut reasoning,
                &mut cached,
                &mut tools,
                &mut saw_text,
            )
            .events
            {
                if let LineOutcome::PublicSummary(text) = outcome {
                    summary.push_str(&text);
                }
            }
        }
        assert!(!saw_text);
        assert_eq!(summary, "**Checking files**\n\n**Preparing frontend review**\n\n**Capturing command output**\n\n**Checking the result**");
    }

    #[test]
    fn responses_incomplete_falls_back_to_final_text_and_marks_output_limit() {
        let mut input = None;
        let mut output = None;
        let mut reasoning = None;
        let mut cached = None;
        let mut tools = ResponseToolCallAssembler::default();
        let mut saw_text = false;
        let events = parse_response_data_line(
            br#"data: {"type":"response.incomplete","response":{"incomplete_details":{"reason":"max_output_tokens"},"output":[{"type":"message","content":[{"type":"output_text","text":"Partial answer"}]}]}}"#,
            &mut input, &mut output, &mut reasoning, &mut cached, &mut tools, &mut saw_text,
        ).events;
        assert!(events
            .iter()
            .any(|event| matches!(event, LineOutcome::Delta(text) if text == "Partial answer")));
        assert!(events.iter().any(|event| matches!(
            event,
            LineOutcome::Finish(crate::providers::traits::FinishReason::Length)
        )));
        assert!(events
            .iter()
            .any(|event| matches!(event, LineOutcome::Done)));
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
                StreamEvent::ThinkingStarted
                | StreamEvent::ToolCall(_)
                | StreamEvent::ToolProgress { .. } => {}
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
        let mut started = 0;
        let mut done = false;
        while let Some(ev) = stream.next().await {
            match ev.unwrap() {
                StreamEvent::Delta(t) => answer.push_str(&t),
                StreamEvent::Thinking(t) => thinking.push_str(&t),
                StreamEvent::ThinkingStarted => started += 1,
                StreamEvent::ToolCall(_) | StreamEvent::ToolProgress { .. } => {}
                StreamEvent::Done { .. } => done = true,
            }
        }
        assert_eq!(started, 1);
        assert!(thinking.is_empty(), "raw reasoning should stay private");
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

    #[tokio::test]
    async fn endpoint_user_agent_is_sent_when_configured() {
        use axum::http::HeaderMap;
        let captured: std::sync::Arc<std::sync::Mutex<Option<String>>> =
            std::sync::Arc::new(std::sync::Mutex::new(None));
        let cap = captured.clone();
        let app = Router::new().route(
            "/chat/completions",
            post(
                |headers: HeaderMap, body: Json<serde_json::Value>| async move {
                    assert_eq!(body.0["stream"], false);
                    *cap.lock().unwrap() = headers
                        .get("user-agent")
                        .and_then(|v| v.to_str().ok())
                        .map(|s| s.to_string());
                    Json(serde_json::json!({
                        "choices": [{ "message": { "content": "ok" } }]
                    }))
                },
            ),
        );
        let base = start_server(app).await;
        let provider = OpenAiCompatProvider::from_endpoint(EndpointConfig {
            user_agent: "XingBrowser/5.0 (compatible)".into(),
            ..EndpointConfig::new("xingtest", "test-key", base)
        });
        let c = provider.complete(sample_request()).await.unwrap();
        assert_eq!(c.content, "ok");
        let sent = captured.lock().unwrap().clone();
        assert_eq!(
            sent.as_deref(),
            Some("XingBrowser/5.0 (compatible)"),
            "the configured User-Agent must be sent upstream"
        );
    }

    #[tokio::test]
    async fn responses_complete_parses_output_text_and_usage() {
        let app = Router::new().route(
            "/responses",
            post(|Json(body): Json<serde_json::Value>| async move {
                assert_eq!(body["store"], false);
                Json(serde_json::json!({
                    "output": [{ "type": "message", "content": [{ "type": "output_text", "text": "Responses answer" }] }],
                    "usage": { "input_tokens": 8, "output_tokens": 3, "input_tokens_details": { "cached_tokens": 2 }, "output_tokens_details": { "reasoning_tokens": 1 } }
                }))
            }),
        );
        let base = start_server(app).await;
        let provider = OpenAiCompatProvider::from_endpoint(EndpointConfig {
            chat_protocol: ChatProtocol::Responses,
            ..EndpointConfig::new("responses", "test-key", base)
        });
        let result = provider.complete(sample_request()).await.unwrap();
        assert_eq!(result.content, "Responses answer");
        assert_eq!(result.input_tokens, Some(8));
        assert_eq!(result.output_tokens, Some(3));
        assert_eq!(result.reasoning_tokens, Some(1));
        assert_eq!(result.cached_input_tokens, Some(2));
    }

    #[tokio::test]
    async fn responses_stream_posts_responses_shape_and_assembles_tool_calls() {
        let app = Router::new().route(
            "/responses",
            post(|Json(body): Json<serde_json::Value>| async move {
                assert_eq!(body["stream"], true);
                assert_eq!(body["store"], false);
                assert!(body.get("input").is_some());
                assert!(body.get("messages").is_none());
                let events = [
                    serde_json::json!({"type":"response.output_text.delta","delta":"Answer"}),
                    serde_json::json!({"type":"response.output_item.added","output_index":1,"item":{"id":"fc_item","type":"function_call","call_id":"call_1","name":"calculator","arguments":""}}),
                    serde_json::json!({"type":"response.function_call_arguments.delta","item_id":"fc_item","delta":r#"{"expression":"2+2"}"#}),
                    serde_json::json!({"type":"response.completed","response":{"usage":{"input_tokens":10,"output_tokens":4},"output":[{"type":"message","content":[{"type":"output_text","text":"Answer"}]},{"id":"fc_item","type":"function_call","call_id":"call_1","name":"calculator","arguments":r#"{"expression":"2+2"}"#}]}}),
                ];
                let body = events.into_iter().map(|event| format!("data: {event}\n\n")).collect::<String>();
                ([("content-type", "text/event-stream")], axum::body::Body::from(body))
            }),
        );
        let base = start_server(app).await;
        let provider = OpenAiCompatProvider::from_endpoint(EndpointConfig {
            chat_protocol: ChatProtocol::Responses,
            ..EndpointConfig::new("responses", "test-key", base)
        });
        let mut request = sample_request();
        request.tools = Some(vec![ToolSpec {
            name: "calculator".into(),
            description: "Compute".into(),
            parameters: serde_json::json!({"type":"object"}),
        }]);
        let cancellation = watch::channel(false).1;
        let mut stream = provider.stream(request, cancellation).await.unwrap();
        let mut text = String::new();
        let mut call = None;
        let mut usage = None;
        while let Some(event) = stream.next().await {
            match event.unwrap() {
                StreamEvent::Delta(delta) => text.push_str(&delta),
                StreamEvent::ToolCall(tool) => call = Some(tool),
                StreamEvent::Done {
                    input_tokens,
                    output_tokens,
                    finish_reason,
                    ..
                } => usage = Some((input_tokens, output_tokens, finish_reason)),
                StreamEvent::ThinkingStarted
                | StreamEvent::Thinking(_)
                | StreamEvent::ToolProgress { .. } => {}
            }
        }
        assert_eq!(text, "Answer");
        let call = call.unwrap();
        assert_eq!(call.id, "call_1");
        assert_eq!(call.name, "calculator");
        assert_eq!(call.arguments, r#"{"expression":"2+2"}"#);
        assert_eq!(
            usage,
            Some((
                Some(10),
                Some(4),
                crate::providers::traits::FinishReason::Stop
            ))
        );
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
                StreamEvent::ThinkingStarted
                | StreamEvent::ToolCall(_)
                | StreamEvent::ToolProgress { .. } => {}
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
    async fn silent_reasoning_outlives_endpoint_timeout_and_finishes_without_eof() {
        use axum::body::Body;
        let app = Router::new().route("/chat/completions", post(|| async {
            let chunks = async_stream::stream! {
                yield Ok::<_, std::convert::Infallible>(": connected\n\n".to_string());
                tokio::time::sleep(Duration::from_millis(100)).await;
                yield Ok("data: {\"choices\":[{\"delta\":{\"content\":\"finished with\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":2}}\n\n".to_string());
                std::future::pending::<()>().await; // Socket remains open forever.
            };
            ([("content-type", "text/event-stream")], Body::from_stream(chunks))
        }));
        let base = start_server(app).await;
        let p = OpenAiCompatProvider::from_endpoint(EndpointConfig {
            timeout: Duration::from_millis(20),
            retry_count: 1,
            ..EndpointConfig::new("test", "test-key", base)
        });
        let stream = p
            .stream(sample_request(), watch::channel(false).1)
            .await
            .unwrap();
        let events = tokio::time::timeout(Duration::from_secs(2), stream.collect::<Vec<_>>())
            .await
            .unwrap();
        assert!(events
            .iter()
            .any(|e| matches!(e, Ok(StreamEvent::Delta(s)) if s == "finished with")));
        assert!(events.iter().any(|e| matches!(
            e,
            Ok(StreamEvent::Done {
                input_tokens: Some(3),
                output_tokens: Some(2),
                finish_reason: FinishReason::Stop,
                ..
            })
        )));
        assert!(events.iter().all(|e| e.is_ok()));
    }

    #[tokio::test]
    async fn usage_after_finish_in_a_separate_chunk_is_preserved() {
        use axum::body::Body;
        let app = Router::new().route("/chat/completions", post(|Json(body): Json<serde_json::Value>| async move {
            assert_eq!(body.pointer("/stream_options/include_usage"), Some(&serde_json::json!(true)));
            let chunks = async_stream::stream! {
                yield Ok::<_, std::convert::Infallible>("data: {\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\n");
                tokio::time::sleep(Duration::from_millis(50)).await;
                yield Ok("data: {\"choices\":[],\"usage\":{\"prompt_tokens\":1234,\"completion_tokens\":8}}\n\n");
                std::future::pending::<()>().await;
            };
            ([("content-type", "text/event-stream")], Body::from_stream(chunks))
        }));
        let base = start_server(app).await;
        let events = provider(&base)
            .stream(sample_request(), watch::channel(false).1)
            .await
            .unwrap()
            .collect::<Vec<_>>()
            .await;
        assert!(events.iter().any(|e| matches!(
            e,
            Ok(StreamEvent::Done {
                input_tokens: Some(1234),
                output_tokens: Some(8),
                finish_reason: FinishReason::Stop,
                ..
            })
        )));
    }

    #[tokio::test]
    async fn cancellation_releases_a_request_waiting_for_headers() {
        let (started_tx, mut started_rx) = tokio::sync::mpsc::unbounded_channel();
        let app = Router::new().route(
            "/chat/completions",
            post(move || {
                let started_tx = started_tx.clone();
                async move {
                    let _ = started_tx.send(());
                    std::future::pending::<String>().await
                }
            }),
        );
        let base = start_server(app).await;
        let p = provider(&base);
        let (cancel_tx, cancel_rx) = watch::channel(false);
        let request = tokio::spawn(async move { p.stream(sample_request(), cancel_rx).await });
        tokio::time::timeout(Duration::from_secs(2), started_rx.recv())
            .await
            .unwrap()
            .unwrap();
        cancel_tx.send(true).unwrap();
        let result = tokio::time::timeout(Duration::from_secs(2), request)
            .await
            .unwrap()
            .unwrap();
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn cancellation_releases_a_silent_body_without_claiming_clean_completion() {
        use axum::body::Body;
        let app = Router::new().route(
            "/chat/completions",
            post(|| async {
                let chunks = async_stream::stream! {
                    yield Ok::<_, std::convert::Infallible>(": connected\n\n".to_string());
                    std::future::pending::<()>().await;
                };
                (
                    [("content-type", "text/event-stream")],
                    Body::from_stream(chunks),
                )
            }),
        );
        let base = start_server(app).await;
        let p = provider(&base);
        let (cancel_tx, cancel_rx) = watch::channel(false);
        let stream = p.stream(sample_request(), cancel_rx).await.unwrap();
        cancel_tx.send(true).unwrap();
        let events = tokio::time::timeout(Duration::from_secs(2), stream.collect::<Vec<_>>())
            .await
            .unwrap();
        assert!(!events.iter().any(|e| matches!(
            e,
            Ok(StreamEvent::Done {
                finish_reason: FinishReason::Stop,
                ..
            })
        )));
    }

    #[test]
    fn flat_and_nested_chat_fragments_keep_distinct_slots_through_late_snapshots() {
        use serde_json::json;
        let mut tools = ToolCallAssembler::default();
        tools.absorb(&json!({"name":"web_search", "arguments":{"query":"first"}}));
        tools.absorb(&json!({"call_id":"b", "function":{"name":"create_file"}}));
        tools.absorb(&json!({"call_id":"b", "arguments":r#"{"path":"b.md"}"#}));
        tools.absorb_part(
            &json!({"id":"b", "name":"create_file", "arguments":""}),
            Some(0),
        );
        let calls = tools.finish_calls();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].name, "web_search");
        assert_eq!(calls[0].arguments, r#"{"query":"first"}"#);
        assert_eq!(calls[1].id, "b");
        assert_eq!(calls[1].arguments, r#"{"path":"b.md"}"#);
    }

    #[test]
    fn responses_snapshot_links_separate_item_and_call_id_fragments_once() {
        use serde_json::json;
        let mut tools = ResponseToolCallAssembler::default();
        tools.absorb(&json!({"type":"response.output_item.added","item":{"type":"function_call","id":"i","name":"create_file"}}), None);
        tools.absorb(&json!({"type":"response.function_call_arguments.delta","call_id":"c","delta":"partial"}), None);
        tools.absorb(&json!({"type":"function_call","id":"other","call_id":"second","name":"web_search","arguments":{"query":"test"}}), Some(2));
        let snapshot = json!({"type":"function_call","id":"i","call_id":"c","name":"create_file","arguments":r#"{"path":"index.html","content":"hi"}"#});
        tools.absorb(&snapshot, Some(0));
        tools.absorb(&snapshot, Some(0));
        let calls = tools.finish();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].id, "c");
        assert_eq!(calls[0].arguments, snapshot["arguments"]);
        assert_eq!(calls[1].id, "second");
        assert!(matches!(
            &tools.final_previews[..],
            [
                StreamEvent::ToolProgress {
                    index: 0,
                    lines: Some(1),
                    ..
                },
                StreamEvent::ToolProgress { index: 2, .. }
            ]
        ));
    }

    #[test]
    fn responses_route_parallel_calls_without_item_ids_and_ignore_ambiguous_frames() {
        use serde_json::json;
        let mut tools = ResponseToolCallAssembler::default();
        let mut send = |event| tools.absorb(&event, None);
        send(json!({"type":"response.output_item.added","output_index":2,
            "item":{"type":"function_call","name":"web_search","call_id":"search"}}));
        send(
            json!({"type":"response.function_call_arguments.delta","output_index":5,
            "delta":r#"{"path":"a.md","content":"one"#}),
        );
        send(json!({"type":"response.output_item.added","output_index":5,
            "item":{"type":"function_call","id":"file-item","name":"create_file","arguments":""}}));
        send(
            json!({"type":"response.function_call_arguments.delta","call_id":"search",
            "delta":r#"{"query":"weather"}"#}),
        );
        send(
            json!({"type":"response.function_call_arguments.delta","item_id":"file-item",
            "call_id":"write","delta":r#"\ntwo"}"#}),
        );
        // A conflicting pair, a missing position, and an ambiguous position
        // must never splice a different call's arguments into these drafts.
        send(
            json!({"type":"response.function_call_arguments.delta","item_id":"file-item",
            "call_id":"search","delta":"bad"}),
        );
        send(json!({"type":"response.function_call_arguments.delta","delta":"bad"}));
        send(json!({"type":"response.output_item.done","output_index":2,
            "item":{"type":"function_call","call_id":"write","arguments":""}}));
        send(
            json!({"type":"response.function_call_arguments.delta","output_index":2,"delta":"bad"}),
        );
        assert_eq!(tools.calls.len(), 2);
        let calls = tools.finish();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].id, "search");
        assert_eq!(calls[0].arguments, r#"{"query":"weather"}"#);
        assert_eq!(calls[1].id, "write");
        assert_eq!(
            calls[1].arguments,
            r#"{"path":"a.md","content":"one\ntwo"}"#
        );
    }

    #[tokio::test]
    async fn streaming_requests_ask_for_unbuffered_sse_and_respect_endpoint_overrides() {
        use axum::http::HeaderMap;
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let app = Router::new().route(
            "/chat/completions",
            post(move |headers: HeaderMap| async move {
                tx.send(headers).unwrap();
                "data: [DONE]\n\n"
            }),
        );
        let base = start_server(app).await;
        let mut provider = provider(&base);
        let url = provider.operation_url("chat");
        let mut cancel = watch::channel(false).1;
        for stream in [false, true, true] {
            let body = provider.body(&sample_request(), stream);
            provider
                .post_chat(&url, &body, &mut cancel, 1)
                .await
                .unwrap();
            let headers = rx.recv().await.unwrap();
            if !stream {
                assert!(!headers.contains_key("cache-control"));
            } else if provider.extra_headers.is_empty() {
                assert_eq!(headers["accept"], "text/event-stream");
                assert_eq!(headers["accept-encoding"], "identity");
                assert_eq!(headers["cache-control"], "no-cache, no-transform");
                provider.extra_headers = vec![("Accept-Encoding".into(), "gzip".into())];
            } else {
                assert_eq!(headers.get_all("accept-encoding").iter().count(), 1);
                assert_eq!(headers["accept-encoding"], "gzip");
            }
        }
    }

    #[tokio::test]
    async fn file_counts_arrive_before_the_tool_can_execute_on_both_protocols() {
        use axum::body::Body;
        use serde_json::json;
        for (protocol, relay) in [
            (ChatProtocol::ChatCompletions, false),
            (ChatProtocol::ChatCompletions, true),
            (ChatProtocol::Responses, false),
            (ChatProtocol::Responses, true),
        ] {
            let first = r#"{"name":"notes.md","content":"1\n2\n3\n4\n5\n6\n7\n8"#;
            let last = r#"\n9"}"#;
            let full = format!("{first}{last}");
            let second = std::sync::Arc::new(tokio::sync::Notify::new());
            let finish = std::sync::Arc::new(tokio::sync::Notify::new());
            let (path, begin, more, terminal) = match protocol {
                ChatProtocol::ChatCompletions if relay => (
                    "/chat/completions",
                    format!(
                        "data: {}\n\n",
                        json!({"choices":[{"delta":{"tool_calls":[{"name":"create_document","arguments":first}]}}]})
                    ),
                    json!({"choices":[{"delta":{"tool_calls":[{"call_id":"a","arguments":last}]}}]}),
                    json!({"choices":[{"message":{"tool_calls":[{"id":"a","name":"create_document","arguments":full}]},"finish_reason":"tool_calls"}]}),
                ),
                ChatProtocol::Responses if relay => {
                    let add = json!({"type":"response.output_item.added","output_index":3,
                        "item":{"type":"function_call","name":"create_document","call_id":"a"}});
                    let start = json!({"type":"response.function_call_arguments.delta","output_index":3,"delta":first});
                    (
                        "/responses",
                        format!("data: {add}\n\ndata: {start}\n\n"),
                        json!({"type":"response.function_call_arguments.delta","call_id":"a","delta":last}),
                        json!({"type":"response.completed","response":{"output":[{"type":"function_call","id":"late","call_id":"a","name":"create_document","arguments":""}]}}),
                    )
                }
                ChatProtocol::ChatCompletions => (
                    "/chat/completions",
                    format!(
                        "data: {}\r\n\r\n",
                        json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"a","function":{"name":"create_document","arguments":first}}]}}]})
                    ),
                    json!({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":last}}]}}]}),
                    json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}),
                ),
                ChatProtocol::Responses => {
                    let item = json!({"id":"fc","type":"function_call","call_id":"a","name":"create_document","arguments":""});
                    let add =
                        json!({"type":"response.output_item.added","output_index":0,"item":item});
                    let start = json!({"type":"response.function_call_arguments.delta","item_id":"fc","delta":first});
                    let mut completed = item;
                    completed["arguments"] = full.clone().into();
                    (
                        "/responses",
                        format!("data: {add}\r\n\r\ndata: {start}\r\n\r\n"),
                        json!({"type":"response.function_call_arguments.delta","item_id":"fc","delta":last}),
                        json!({"type":"response.completed","response":{"output":[completed]}}),
                    )
                }
            };
            let next_line = second.clone();
            let end_call = finish.clone();
            let app = Router::new().route(
                path,
                post(move || async move {
                    let body = async_stream::stream! {
                        yield Ok::<_, std::convert::Infallible>(begin);
                        next_line.notified().await;
                        yield Ok(format!("data: {more}\n\n"));
                        end_call.notified().await;
                        yield Ok(format!("data: {terminal}\n\ndata: [DONE]\n\n"));
                    };
                    (
                        [("content-type", "text/event-stream")],
                        Body::from_stream(body),
                    )
                }),
            );
            let base = start_server(app).await;
            let provider = OpenAiCompatProvider::from_endpoint(EndpointConfig {
                chat_protocol: protocol,
                ..EndpointConfig::new("progress", "test-key", base)
            });
            let mut req = sample_request();
            req.tools = Some(vec![ToolSpec {
                name: "create_document".into(),
                description: "Write".into(),
                parameters: json!({"type":"object"}),
            }]);
            let mut events = provider.stream(req, watch::channel(false).1).await.unwrap();
            if matches!(protocol, ChatProtocol::Responses) {
                assert!(matches!(
                    events.next().await,
                    Some(Ok(StreamEvent::ToolProgress {
                        lines: None,
                        file: None,
                        ..
                    }))
                ));
            }
            for (expected, release) in [(8, second), (9, finish)] {
                let event = tokio::time::timeout(Duration::from_secs(3), events.next())
                    .await
                    .expect("must publish before next frame")
                    .unwrap()
                    .unwrap();
                assert!(
                    matches!(event, StreamEvent::ToolProgress { file: Some(ref name), lines: Some(n), index: 0, .. } if n == expected && name == "notes.md")
                );
                release.notify_one();
            }
            let call = tokio::time::timeout(Duration::from_secs(3), events.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            assert!(matches!(call, StreamEvent::ToolCall(c) if c.id == "a" && c.arguments == full));
            assert!(matches!(
                events.next().await,
                Some(Ok(StreamEvent::Done { .. }))
            ));
        }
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

        // Stop BEFORE the request: no upstream work or synthetic clean Done.
        let (tx, rx) = tokio::sync::watch::channel(false);
        tx.send(true).unwrap();

        let result = tokio::time::timeout(Duration::from_secs(2), p.stream(sample_request(), rx))
            .await
            .unwrap();
        assert!(
            result.is_err(),
            "cancelled request must not start inference"
        );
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
            ("ultra", "max"),
            ("xhigh", "xhigh"),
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
        let mut cached = None;
        let mut asm = ToolCallAssembler::default();
        let line = br#"data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":9,"completion_tokens":41,"completion_tokens_details":{"reasoning_tokens":27}}}"#;
        let ev = parse_data_line(line, &mut out, &mut reasoning, &mut cached, &mut asm).events;
        assert_eq!(out, Some(41));
        assert_eq!(reasoning, Some(27));
        assert!(ev.iter().any(|o| matches!(o, LineOutcome::Finish(_))));
    }

    #[test]
    fn dsml_progress_keeps_sibling_calls_even_in_the_same_delta() {
        let mut filter = DsmlContentFilter::default();
        let first = r#"<|DSML|tool_calls><|DSML|invoke name="web_search"><|DSML|parameter name="query">news</|DSML|parameter></|DSML|invoke><|DSML|invoke name="personal_memory"><|DSML|parameter name="name">private"#;
        let (visible, calls) = filter.push(first);
        assert!(visible.is_empty() && calls.is_empty());
        assert!(matches!(filter.preview_events.as_slice(), [
            StreamEvent::ToolProgress { index: 0, id: Some(a), name, query: Some(q), .. },
            StreamEvent::ToolProgress { index: 1, id: Some(b), file: None, query: None, command: None, lines: None, .. },
        ] if name == "web_search" && q == "news" && a != b));
        let ids = filter.preview.ids.clone();
        filter.preview_events.clear();
        let (_, calls) = filter.push("</|DSML|parameter></|DSML|invoke></|DSML|tool_calls>");
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].id, ids[0]);
        assert_eq!(calls[1].id, ids[1]);
        assert!(filter.preview_events.is_empty());
    }

    #[test]
    fn synthetic_ids_survive_handoff_without_colliding_across_passes() {
        let pass = || {
            let mut asm = ToolCallAssembler::default();
            asm.calls.push(InProgressCall {
                name: "calculator".into(),
                arguments: r#"{"expression":"2+2"}"#.into(),
                ..Default::default()
            });
            let native = asm.finish_calls().pop().unwrap();
            let mut dsml = DsmlContentFilter::default();
            let (_, mut calls) = dsml.push(r#"<|DSML|invoke name="calculator"></|DSML|invoke>"#);
            let embedded = calls.pop().unwrap();
            for (call, event) in [
                (&native, &asm.final_previews[0]),
                (&embedded, &dsml.preview_events[0]),
            ] {
                assert!(
                    matches!(event, StreamEvent::ToolProgress { id: Some(id), .. } if id == &call.id)
                );
            }
            [native.id, embedded.id]
        };
        let [a, b] = pass();
        let [c, d] = pass();
        assert_ne!(a, c);
        assert_ne!(b, d);
    }

    #[test]
    fn dsml_file_progress_follows_prose_before_execution() {
        for bar in ["|", "｜"] {
            let mut filter = DsmlContentFilter::default();
            let marker = format!("{bar}DSML{bar}");
            let example = r#"Saved — here it is.<@tool_calls><@invoke name="create_document"><@parameter name="name">flux-remotion-prompts.md</@parameter><@parameter name="content">one
<main>two</main>
three</@parameter></@invoke></@tool_calls>"#.replace('@', &marker);
            let mut visible = String::new();
            let mut counts = Vec::new();
            let mut calls = Vec::new();
            for c in example.chars() {
                let (text, new_calls) = filter.push(&c.to_string());
                visible.push_str(&text);
                if let Some(StreamEvent::ToolProgress {
                    name,
                    file,
                    lines: Some(n),
                    ..
                }) = filter.preview_events.pop()
                {
                    assert!(new_calls.is_empty());
                    assert_eq!(name, "create_document");
                    assert_eq!(file.as_deref(), Some("flux-remotion-prompts.md"));
                    counts.push(n);
                }
                calls.extend(new_calls);
            }
            assert_eq!(visible, "Saved — here it is.");
            assert_eq!(counts, [1, 2, 3]);
            assert_eq!(calls.len(), 1);
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&calls[0].arguments).unwrap()["content"],
                "one\n<main>two</main>\nthree"
            );
        }
    }

    #[test]
    fn dsml_filter_recovers_leaked_tool_calls_and_strips_markup() {
        let mut f = DsmlContentFilter::default();
        // Normal prose + HTML passes through immediately without buffering.
        let (v0, c0) = f.push("Check a < b and <div>ok</div>.\n");
        assert_eq!(v0, "Check a < b and <div>ok</div>.\n");
        assert!(c0.is_empty());

        // Split across chunks, matching the reported DeepSeek DSML leak.
        let (v1, c1) = f.push("Now update getHoldings.\n\n<\u{ff5c}DS");
        assert_eq!(v1, "Now update getHoldings.\n\n");
        assert!(c1.is_empty());
        let (v2, c2) = f.push(
            "ML\u{ff5c}tool_calls> <\u{ff5c}DSML\u{ff5c}invoke name=\"edit_file\">\n\n\
             </\u{ff5c}DSML\u{ff5c}invoke> </\u{ff5c}DSML\u{ff5c}tool_calls>",
        );
        assert_eq!(v2, "");
        assert_eq!(c2.len(), 1);
        assert_eq!(c2[0].name, "edit_file");
        assert_eq!(c2[0].arguments, "{}");

        // DSML with real parameters parses into JSON arguments.
        let (v3, c3) = f.push(
            "<|DSML|tool_calls><|DSML|invoke name=\"edit_file\">\
             <|DSML|parameter name=\"path\" string=\"true\">src/holdings.ts</|DSML|parameter>\
             <|DSML|parameter name=\"search\">old</|DSML|parameter>\
             <|DSML|parameter name=\"replace\">new</|DSML|parameter>\
             </|DSML|invoke></|DSML|tool_calls>",
        );
        assert_eq!(v3, "");
        assert_eq!(c3.len(), 1);
        assert_eq!(c3[0].name, "edit_file");
        let args: serde_json::Value = serde_json::from_str(&c3[0].arguments).unwrap();
        assert_eq!(args["path"], "src/holdings.ts");
        assert_eq!(args["search"], "old");
        assert_eq!(args["replace"], "new");

        let (tail, c4) = f.finish();
        assert_eq!(tail, "");
        assert!(c4.is_empty());
    }

    #[test]
    fn omitted_index_repeating_function_name_across_fragments_merges_into_one_call() {
        let mut asm = ToolCallAssembler::default();
        // Relay omits `index` and echoes `function.name` on every argument delta.
        asm.absorb(&serde_json::json!({
            "id": "call_read",
            "function": { "name": "read_project_file", "arguments": "" }
        }));
        asm.absorb(&serde_json::json!({
            "id": "call_read",
            "function": { "name": "read_project_file", "arguments": "{\"path\":" }
        }));
        asm.absorb(&serde_json::json!({
            "function": { "name": "read_project_file", "arguments": "\"src/App.tsx\"}" }
        }));
        let calls = asm.finish_calls();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].id, "call_read");
        assert_eq!(calls[0].name, "read_project_file");
        assert_eq!(calls[0].arguments, r#"{"path":"src/App.tsx"}"#);
    }
}

#[cfg(test)]
mod retry_accounting_tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    #[tokio::test]
    async fn retries_last_call_counts_transient_retries() {
        let hits = Arc::new(AtomicUsize::new(0));
        let hits2 = hits.clone();
        let app = axum::Router::new().route(
            "/chat/completions",
            axum::routing::post(move || {
                let n = hits2.fetch_add(1, Ordering::SeqCst);
                async move {
                    if n < 2 {
                        (axum::http::StatusCode::SERVICE_UNAVAILABLE, "busy")
                    } else {
                        (axum::http::StatusCode::OK, "{}")
                    }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let p = OpenAiCompatProvider::configured(
            "logfare",
            "sk-test".into(),
            format!("http://{addr}"),
            "logfare/auto".into(),
            std::time::Duration::from_secs(5),
            3,
        );
        let mut cancel = tokio::sync::watch::channel(false).1;
        let body = serde_json::json!({"model": "auto", "messages": []});
        let resp = p
            .post_chat(
                &format!("http://{addr}/chat/completions"),
                &body,
                &mut cancel,
                1,
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), axum::http::StatusCode::OK);
        assert_eq!(
            p.retries_last_call(),
            2,
            "two transient retries were performed"
        );
        assert_eq!(hits.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn no_retries_reports_zero() {
        let app = axum::Router::new().route(
            "/chat/completions",
            axum::routing::post(|| async { (axum::http::StatusCode::OK, "{}") }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let p = OpenAiCompatProvider::configured(
            "logfare",
            "sk-test".into(),
            format!("http://{addr}"),
            "logfare/auto".into(),
            std::time::Duration::from_secs(5),
            3,
        );
        let mut cancel = tokio::sync::watch::channel(false).1;
        let body = serde_json::json!({"model": "auto", "messages": []});
        p.post_chat(
            &format!("http://{addr}/chat/completions"),
            &body,
            &mut cancel,
            1,
        )
        .await
        .unwrap();
        assert_eq!(p.retries_last_call(), 0);
    }
}

#[cfg(test)]
mod failure_classification_tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    async fn provider_hitting(status: axum::http::StatusCode) -> OpenAiCompatProvider {
        let app = axum::Router::new().route(
            "/chat/completions",
            axum::routing::post(move || async move { (status, "nope") }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        OpenAiCompatProvider::configured(
            "logfare",
            "sk-test".into(),
            format!("http://{addr}"),
            "logfare/auto".into(),
            std::time::Duration::from_secs(5),
            1,
        )
    }

    #[tokio::test]
    async fn a_429_is_a_confirmed_rejection() {
        let p = provider_hitting(axum::http::StatusCode::TOO_MANY_REQUESTS).await;
        let mut cancel = tokio::sync::watch::channel(false).1;
        let body = serde_json::json!({"model": "auto", "messages": []});
        let _ = p
            .post_chat(
                &format!("{}/chat/completions", p.base_url),
                &body,
                &mut cancel,
                1,
            )
            .await;
        assert!(
            p.last_failure_rejected(),
            "429 means the request was not processed"
        );
    }

    #[tokio::test]
    async fn a_503_is_ambiguous_not_a_confirmed_rejection() {
        // A 503 may occur AFTER the upstream processed the request, so it must be
        // treated conservatively (charged), never assumed free.
        let p = provider_hitting(axum::http::StatusCode::SERVICE_UNAVAILABLE).await;
        let mut cancel = tokio::sync::watch::channel(false).1;
        let body = serde_json::json!({"model": "auto", "messages": []});
        let _ = p
            .post_chat(
                &format!("{}/chat/completions", p.base_url),
                &body,
                &mut cancel,
                1,
            )
            .await;
        assert!(
            !p.last_failure_rejected(),
            "503 is ambiguous and must not be assumed unprocessed"
        );
    }

    #[tokio::test]
    async fn a_connection_failure_is_a_confirmed_rejection() {
        // Nothing is listening on this port: the request never reached a provider.
        let p = OpenAiCompatProvider::configured(
            "logfare",
            "sk-test".into(),
            "http://127.0.0.1:1".into(),
            "logfare/auto".into(),
            std::time::Duration::from_secs(2),
            1,
        );
        let mut cancel = tokio::sync::watch::channel(false).1;
        let body = serde_json::json!({"model": "auto", "messages": []});
        let _ = p
            .post_chat("http://127.0.0.1:1/chat/completions", &body, &mut cancel, 1)
            .await;
        assert!(p.last_failure_rejected());
    }

    #[tokio::test]
    async fn a_400_is_a_confirmed_rejection() {
        let p = provider_hitting(axum::http::StatusCode::BAD_REQUEST).await;
        let mut cancel = tokio::sync::watch::channel(false).1;
        let body = serde_json::json!({"model": "auto", "messages": []});
        let _ = p
            .post_chat(
                &format!("{}/chat/completions", p.base_url),
                &body,
                &mut cancel,
                1,
            )
            .await;
        assert!(p.last_failure_rejected());
    }

    #[tokio::test]
    async fn retries_are_counted() {
        let hits = Arc::new(AtomicUsize::new(0));
        let hits2 = hits.clone();
        let app = axum::Router::new().route(
            "/chat/completions",
            axum::routing::post(move || {
                let n = hits2.fetch_add(1, Ordering::SeqCst);
                async move {
                    if n < 1 {
                        (axum::http::StatusCode::TOO_MANY_REQUESTS, "slow down")
                    } else {
                        (axum::http::StatusCode::OK, "{}")
                    }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let p = OpenAiCompatProvider::configured(
            "logfare",
            "sk-test".into(),
            format!("http://{addr}"),
            "logfare/auto".into(),
            std::time::Duration::from_secs(5),
            3,
        );
        let mut cancel = tokio::sync::watch::channel(false).1;
        let body = serde_json::json!({"model": "auto", "messages": []});
        p.post_chat(
            &format!("http://{addr}/chat/completions"),
            &body,
            &mut cancel,
            1,
        )
        .await
        .unwrap();
        assert_eq!(p.retries_last_call(), 1);
    }
}
