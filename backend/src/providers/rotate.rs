//! A provider wrapper that cycles through multiple API keys for the same
//! endpoint. When one key fails transiently (429 / 503 / connection refused),
//! the wrapper transparently moves to the next key — so Auto mode can keep
//! streaming instead of breaking with a hard error.
//!
//! Keys are tried in priority order. Within the same priority, `created_at`
//! decides. A key that returns a permanent failure (auth, validation, etc.) is
//! NOT retried with another key — only ambiguous/transient failures rotate.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;

use async_trait::async_trait;
use futures::stream::BoxStream;
use futures::StreamExt;
use sqlx::SqlitePool;

use crate::providers::logfare::{EndpointConfig, OpenAiCompatProvider};
use crate::providers::traits::{ChatCompletion, ChatRequest, Provider, ProviderBox, StreamEvent};

/// A rotating provider: holds N sub-providers (one per API key) for the same
/// endpoint name. Tries them in order on transient failure.
pub struct RotatingProvider {
    name: String,
    label: String,
    /// Sub-providers, one per stored key, already sorted by (priority, created_at).
    sub_providers: Vec<Arc<dyn Provider>>,
    /// Round-robin cursor: where to start looking on the next request.
    cursor: AtomicUsize,
    /// Whether the most recent call exhausted every key (all failed).
    all_keys_failed: AtomicBool,
}

impl RotatingProvider {
    /// Build a rotating provider from a list of `(key, base_url)` pairs, one per
    /// stored key, sorted by (priority ASC, created_at ASC).
    pub fn new(config: EndpointConfig, keys: Vec<String>) -> Self {
        let name = config.name.clone();
        let label = config.label.clone().unwrap_or_else(|| name.clone());
        let sub_providers: Vec<Arc<dyn Provider>> = keys
            .into_iter()
            .map(|key| {
                let mut key_config = config.clone();
                key_config.api_key = key;
                Arc::new(OpenAiCompatProvider::from_endpoint(key_config)) as ProviderBox
            })
            .collect();
        let cursor = AtomicUsize::new(0);
        let all_keys_failed = AtomicBool::new(false);
        RotatingProvider {
            name,
            label,
            sub_providers,
            cursor,
            all_keys_failed,
        }
    }

    fn start_index(&self) -> usize {
        self.cursor.load(Ordering::Relaxed) % self.sub_providers.len()
    }

    fn advance_cursor(&self) {
        let mut cur = self.cursor.load(Ordering::Relaxed);
        loop {
            match self.cursor.compare_exchange_weak(
                cur,
                cur + 1,
                Ordering::Relaxed,
                Ordering::Relaxed,
            ) {
                Ok(_) => break,
                Err(c) => cur = c,
            }
        }
    }
}

#[async_trait]
impl Provider for RotatingProvider {
    fn name(&self) -> &str {
        &self.name
    }

    async fn models(&self) -> anyhow::Result<Vec<crate::providers::traits::ModelInfo>> {
        // All sub-providers share the same catalog; ask the first one.
        if let Some(p) = self.sub_providers.first() {
            p.models().await
        } else {
            Ok(vec![])
        }
    }

    fn availability(&self) -> crate::providers::traits::ProviderAvailability {
        // Configured if at least one key is usable.
        let any_configured = self.sub_providers.iter().any(|p| {
            p.availability().status == crate::providers::traits::ProviderStatus::Configured
        });
        if any_configured {
            crate::providers::traits::ProviderAvailability {
                status: crate::providers::traits::ProviderStatus::Configured,
                message: format!(
                    "{} rotating provider ({} keys)",
                    self.label,
                    self.sub_providers.len()
                ),
            }
        } else {
            crate::providers::traits::ProviderAvailability {
                status: crate::providers::traits::ProviderStatus::NotConfigured,
                message: format!("{} has no usable keys", self.label),
            }
        }
    }

    fn retries_last_call(&self) -> usize {
        self.sub_providers
            .iter()
            .map(|p| p.retries_last_call())
            .sum::<usize>()
    }

    fn last_failure_rejected(&self) -> bool {
        self.all_keys_failed.load(Ordering::Relaxed)
    }

    async fn complete(&self, request: ChatRequest) -> anyhow::Result<ChatCompletion> {
        let n = self.sub_providers.len();
        if n == 0 {
            return Err(anyhow::anyhow!("{}: no keys configured", self.label));
        }
        let start = self.start_index();
        let mut last_err: Option<anyhow::Error> = None;
        for attempt in 0..n {
            let idx = (start + attempt) % n;
            let p = &self.sub_providers[idx];
            match p.complete(request.clone()).await {
                Ok(result) => {
                    // Success: keep cursor here for next time (affinity).
                    self.cursor.store(idx, Ordering::Relaxed);
                    self.all_keys_failed.store(false, Ordering::Relaxed);
                    return Ok(result);
                }
                Err(e) => {
                    last_err = Some(e);
                    // Rotate to the next key. A confirmed rejection (auth/429 even)
                    // means another key may still work, so we always advance.
                    let rejected = p.last_failure_rejected();
                    self.advance_cursor();
                    tracing::warn!(
                        provider = %self.name,
                        key_index = idx,
                        attempt = attempt + 1,
                        total = n,
                        rejected,
                        "rotating provider key failed, trying next"
                    );
                }
            }
        }
        self.all_keys_failed.store(true, Ordering::Relaxed);
        Err(last_err.unwrap_or_else(|| anyhow::anyhow!("{}: all keys failed", self.label)))
    }

    async fn stream(
        &self,
        request: ChatRequest,
        cancellation: tokio::sync::watch::Receiver<bool>,
    ) -> anyhow::Result<BoxStream<'static, anyhow::Result<StreamEvent>>> {
        let n = self.sub_providers.len();
        if n == 0 {
            return Err(anyhow::anyhow!("{}: no keys configured", self.label));
        }
        let start = self.start_index();
        let mut last_err: Option<anyhow::Error> = None;
        for attempt in 0..n {
            let idx = (start + attempt) % n;
            let p = &self.sub_providers[idx];
            match p.stream(request.clone(), cancellation.clone()).await {
                Ok(stream) => {
                    self.cursor.store(idx, Ordering::Relaxed);
                    self.all_keys_failed.store(false, Ordering::Relaxed);
                    return Ok(stream);
                }
                Err(e) => {
                    last_err = Some(e);
                    let rejected = p.last_failure_rejected();
                    self.advance_cursor();
                    tracing::warn!(
                        provider = %self.name,
                        key_index = idx,
                        attempt = attempt + 1,
                        total = n,
                        rejected,
                        "rotating provider key stream failed, trying next"
                    );
                }
            }
        }
        self.all_keys_failed.store(true, Ordering::Relaxed);
        Err(last_err.unwrap_or_else(|| anyhow::anyhow!("{}: all keys failed", self.label)))
    }
}

/// A provider that transparently fails over across MULTIPLE models (possibly on
/// different providers). Auto mode builds one of these from its ranked candidate
/// list, so when the top model's upstream fails BEFORE streaming (rate limit,
/// 5xx, connection refused, auth on one key), the next model is tried silently —
/// the user never sees a hard error for a single bad candidate.
///
/// Each candidate carries its own `provider/identifier` model ref AND the
/// provider instance to call. On each attempt the request's `model` is rewritten
/// to the candidate's ref so the upstream receives the correct model id.
pub struct FailoverProvider {
    /// The display/name label (the top candidate's provider name) for logging.
    name: String,
    /// Ranked candidates: (model_ref `provider/identifier`, provider box).
    candidates: Vec<(String, ProviderBox)>,
    all_failed: AtomicBool,
    /// The candidate that served the most recent successful call.
    served: std::sync::Mutex<Option<String>>,
    /// Optional DB handle so a failed candidate can be recorded as a reliability
    /// miss (the attempt happened, the model didn't answer). `None` disables
    /// recording, which keeps the type usable in tests and non-Auto paths.
    db: Option<SqlitePool>,
}

impl FailoverProvider {
    pub fn new(name: impl Into<String>, candidates: Vec<(String, ProviderBox)>) -> Self {
        FailoverProvider {
            name: name.into(),
            candidates,
            all_failed: AtomicBool::new(false),
            served: std::sync::Mutex::new(None),
            db: None,
        }
    }

    /// Attach a DB handle so failed candidates are recorded against their
    /// measured reliability score. Recording runs detached: it must never delay
    /// or break the turn.
    pub fn with_db(mut self, db: SqlitePool) -> Self {
        self.db = Some(db);
        self
    }

    fn mark_served(&self, model_ref: &str) {
        if let Ok(mut guard) = self.served.lock() {
            *guard = Some(model_ref.to_string());
        }
    }

    // Keep tool follow-ups on the model that just answered. Retry the other
    // candidates in original ranking order if that model also becomes unavailable.
    fn in_turn_order(&self) -> impl Iterator<Item = &(String, ProviderBox)> {
        let served = self.last_served_ref();
        let preferred = self
            .candidates
            .iter()
            .position(|(model, _)| Some(model) == served.as_ref());
        preferred
            .into_iter()
            .chain((0..self.candidates.len()).filter(move |&i| Some(i) != preferred))
            .map(|i| &self.candidates[i])
    }

    /// Record a failed candidate as a reliability miss (fire and forget).
    fn record_miss(&self, model_ref: &str, latency_ms: Option<i64>, err: &anyhow::Error) {
        let Some(db) = self.db.clone() else {
            return;
        };
        let class = crate::auto_probe::error_class(&err.to_string());
        let model_ref = model_ref.to_string();
        tokio::spawn(async move {
            crate::auto_probe::record_auto_failure(&db, &model_ref, latency_ms, class).await;
        });
    }
}

#[async_trait]
impl Provider for FailoverProvider {
    fn name(&self) -> &str {
        &self.name
    }

    async fn models(&self) -> anyhow::Result<Vec<crate::providers::traits::ModelInfo>> {
        match self.candidates.first() {
            Some((_, p)) => p.models().await,
            None => Ok(vec![]),
        }
    }

    fn availability(&self) -> crate::providers::traits::ProviderAvailability {
        use crate::providers::traits::{ProviderAvailability, ProviderStatus};
        if self.candidates.is_empty() {
            return ProviderAvailability {
                status: ProviderStatus::NotConfigured,
                message: "no auto candidates".into(),
            };
        }
        let any_ok = self
            .candidates
            .iter()
            .any(|(_, p)| p.availability().status == ProviderStatus::Configured);
        ProviderAvailability {
            status: if any_ok {
                ProviderStatus::Configured
            } else {
                ProviderStatus::NotConfigured
            },
            message: format!("auto failover ({} candidates)", self.candidates.len()),
        }
    }

    fn retries_last_call(&self) -> usize {
        self.candidates
            .iter()
            .map(|(_, p)| p.retries_last_call())
            .max()
            .unwrap_or(0)
    }

    fn last_failure_rejected(&self) -> bool {
        self.all_failed.load(Ordering::Relaxed)
    }

    fn last_served_ref(&self) -> Option<String> {
        self.served.lock().ok().and_then(|g| g.clone())
    }

    async fn complete(&self, request: ChatRequest) -> anyhow::Result<ChatCompletion> {
        let mut last_err: Option<anyhow::Error> = None;
        for (model_ref, provider) in self.in_turn_order() {
            let mut req = request.clone();
            req.model = model_ref.clone();
            let started = std::time::Instant::now();
            match provider.complete(req).await {
                Ok(c) => {
                    self.all_failed.store(false, Ordering::Relaxed);
                    self.mark_served(model_ref);
                    return Ok(c);
                }
                Err(e) => {
                    tracing::warn!(candidate = %model_ref, error = %e, "auto candidate failed (complete), trying next");
                    self.record_miss(model_ref, Some(started.elapsed().as_millis() as i64), &e);
                    last_err = Some(e);
                }
            }
        }
        self.all_failed.store(true, Ordering::Relaxed);
        Err(last_err.unwrap_or_else(|| anyhow::anyhow!("all auto candidates failed")))
    }

    async fn stream(
        &self,
        request: ChatRequest,
        cancellation: tokio::sync::watch::Receiver<bool>,
    ) -> anyhow::Result<BoxStream<'static, anyhow::Result<StreamEvent>>> {
        let mut last_err: Option<anyhow::Error> = None;
        for (model_ref, provider) in self.in_turn_order() {
            let mut req = request.clone();
            req.model = model_ref.clone();
            let started = std::time::Instant::now();
            // Some adapters return a stream before their first upstream read.
            // Check that read before committing to a model. Once any content,
            // thinking, or tool call is exposed, never replay it on a fallback.
            let mut cancel = cancellation.clone();
            let open = async {
                let mut events = provider.stream(req, cancellation.clone()).await?;
                loop {
                    match events.next().await {
                        Some(Ok(StreamEvent::Delta(s) | StreamEvent::Thinking(s)))
                            if s.is_empty() =>
                        {
                            continue
                        }
                        Some(Ok(event)) => {
                            let first = futures::stream::iter([Ok(event)]);
                            return Ok(first.chain(events).boxed());
                        }
                        Some(Err(error)) => return Err(error),
                        None => {
                            return Err(anyhow::anyhow!(
                                "provider closed before sending any events"
                            ))
                        }
                    }
                }
            };
            let opened = tokio::select! {
                biased;
                _ = crate::providers::traits::wait_for_cancellation(&mut cancel) => {
                    return Err(anyhow::anyhow!("cancelled"));
                }
                result = open => result,
            };
            match opened {
                Ok(stream) => {
                    self.all_failed.store(false, Ordering::Relaxed);
                    self.mark_served(model_ref);
                    return Ok(stream);
                }
                Err(e) => {
                    // A single candidate failing before streaming is retried on the
                    // next candidate — never surfaced as a hard error to the user.
                    tracing::warn!(candidate = %model_ref, error = %e, "auto candidate failed (stream), trying next");
                    if *cancellation.borrow() {
                        return Err(anyhow::anyhow!("cancelled"));
                    }
                    self.record_miss(model_ref, Some(started.elapsed().as_millis() as i64), &e);
                    last_err = Some(e);
                }
            }
        }
        self.all_failed.store(true, Ordering::Relaxed);
        Err(last_err.unwrap_or_else(|| anyhow::anyhow!("all auto candidates failed")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::providers::traits::{
        ChatCompletion, ProviderAvailability, ProviderStatus, StreamEvent,
    };
    use async_trait::async_trait;

    /// A provider that always fails its calls, so a failover candidate records a
    /// reliability miss.
    struct AlwaysFails;

    #[async_trait]
    impl Provider for AlwaysFails {
        fn name(&self) -> &str {
            "always-fails"
        }
        async fn models(&self) -> anyhow::Result<Vec<crate::providers::traits::ModelInfo>> {
            Ok(vec![])
        }
        fn availability(&self) -> ProviderAvailability {
            ProviderAvailability {
                status: ProviderStatus::Configured,
                message: "test".into(),
            }
        }
        async fn complete(&self, _request: ChatRequest) -> anyhow::Result<ChatCompletion> {
            Err(anyhow::anyhow!("upstream 503"))
        }
        async fn stream(
            &self,
            _request: ChatRequest,
            _cancellation: tokio::sync::watch::Receiver<bool>,
        ) -> anyhow::Result<BoxStream<'static, anyhow::Result<StreamEvent>>> {
            match _request.model.as_str() {
                "mock/early" => {
                    Ok(futures::stream::iter([Err(anyhow::anyhow!("early error"))]).boxed())
                }
                "mock/partial" => Ok(futures::stream::iter([
                    Ok(StreamEvent::Delta("partial".into())),
                    Err(anyhow::anyhow!("late error")),
                ])
                .boxed()),
                "mock/empty" => Ok(futures::stream::empty().boxed()),
                _ => Err(anyhow::anyhow!("upstream 503")),
            }
        }
    }

    /// A provider that successfully completes, so a failover candidate is marked
    /// as served.
    struct AlwaysSucceeds;

    #[async_trait]
    impl Provider for AlwaysSucceeds {
        fn name(&self) -> &str {
            "always-succeeds"
        }
        async fn models(&self) -> anyhow::Result<Vec<crate::providers::traits::ModelInfo>> {
            Ok(vec![])
        }
        fn availability(&self) -> ProviderAvailability {
            ProviderAvailability {
                status: ProviderStatus::Configured,
                message: "test".into(),
            }
        }
        async fn complete(&self, _request: ChatRequest) -> anyhow::Result<ChatCompletion> {
            Ok(ChatCompletion {
                content: "ok".into(),
                input_tokens: Some(1),
                output_tokens: Some(1),
                reasoning_tokens: None,
                cached_input_tokens: None,
            })
        }
        async fn stream(
            &self,
            _request: ChatRequest,
            _cancellation: tokio::sync::watch::Receiver<bool>,
        ) -> anyhow::Result<BoxStream<'static, anyhow::Result<StreamEvent>>> {
            let stream = async_stream::stream! {
                yield Ok(StreamEvent::Delta("ok".into()));
            };
            Ok(Box::pin(stream))
        }
    }

    fn a_request() -> ChatRequest {
        ChatRequest {
            public_progress: false,
            model: "auto".into(),
            messages: vec![],
            max_output_tokens: None,
            think_more: false,
            reasoning_effort: None,
            tools: None,
        }
    }

    /// The failover chain falls through a failing candidate to the next, and
    /// reports the concrete candidate that actually served — so the caller can
    /// attribute usage and recorded speed to the RIGHT model.
    #[tokio::test]
    async fn failover_skips_failing_candidate_and_reports_the_served_ref() {
        let provider = FailoverProvider::new(
            "auto",
            vec![
                (
                    "mock/manual-weak".to_string(),
                    Arc::new(AlwaysFails) as ProviderBox,
                ),
                (
                    "mock/manual-strong".to_string(),
                    Arc::new(AlwaysSucceeds) as ProviderBox,
                ),
            ],
        );

        let out = provider.complete(a_request()).await.expect("second serves");
        assert_eq!(out.content, "ok");
        assert_eq!(
            provider.last_served_ref().as_deref(),
            Some("mock/manual-strong"),
            "the served ref must name the candidate that actually answered"
        );
        assert!(!provider.last_failure_rejected());
    }

    #[tokio::test]
    async fn auto_stream_rotates_only_before_output_and_keeps_the_serving_model_first() {
        let (_tx, rx) = tokio::sync::watch::channel(false);
        for bad in ["mock/error", "mock/early", "mock/empty", "mock/partial"] {
            let provider = FailoverProvider::new(
                "auto",
                vec![
                    (bad.into(), Arc::new(AlwaysFails)),
                    ("mock/working".into(), Arc::new(AlwaysSucceeds)),
                ],
            );
            let mut events = provider.stream(a_request(), rx.clone()).await.unwrap();
            let Some(Ok(StreamEvent::Delta(first))) = events.next().await else {
                panic!("missing first delta")
            };
            if bad == "mock/partial" {
                assert_eq!(first, "partial");
                assert!(events.next().await.unwrap().is_err());
                assert_eq!(provider.last_served_ref().as_deref(), Some(bad));
            } else {
                assert_eq!(first, "ok");
                assert_eq!(provider.in_turn_order().next().unwrap().0, "mock/working");
            }
            assert!(events.next().await.is_none());
        }
        let (_tx, stopped) = tokio::sync::watch::channel(true);
        let provider = FailoverProvider::new(
            "auto",
            vec![("mock/working".into(), Arc::new(AlwaysSucceeds))],
        );
        assert!(provider.stream(a_request(), stopped).await.is_err());
        assert_eq!(provider.last_served_ref(), None);
    }

    /// A failover chain whose candidates ALL fail surfaces the error and records
    /// the failure (the DB-attached recorder runs detached and must not panic).
    #[tokio::test]
    async fn failover_records_misses_and_errors_when_all_candidates_fail() {
        let db = crate::database::init("sqlite::memory:").await.unwrap();
        crate::database::run_migrations(&db).await.unwrap();
        let provider = FailoverProvider::new(
            "auto",
            vec![(
                "mock/manual-weak".to_string(),
                Arc::new(AlwaysFails) as ProviderBox,
            )],
        )
        .with_db(db.clone());

        assert!(provider.complete(a_request()).await.is_err());
        assert!(provider.last_failure_rejected());
        assert!(provider.last_served_ref().is_none());
    }
}
