//! Sing AI backend library.
//!
//! Exposes the application modules so both the server binary (`main.rs`) and
//! the CLI binary (`bin/admin_cli.rs`) can share them.

pub mod admin;
pub mod auth;
pub mod auto_probe;
pub mod auto_router;
pub mod capabilities;
pub mod chat;
pub mod config;
pub mod database;
pub mod embedding;
pub mod errors;
pub mod middleware;
pub mod models;
pub mod providers;
pub mod routes;
pub mod subagent;
pub mod tools;
pub mod usage;

use std::sync::Arc;

use axum::Router;
use futures::FutureExt;
use tower_http::cors::CorsLayer;
use tower_http::request_id::{MakeRequestUuid, PropagateRequestIdLayer, SetRequestIdLayer};
use tower_http::trace::TraceLayer;
use tracing_subscriber::EnvFilter;

use self::config::Config;

/// Shared application state handed to all handlers.
#[derive(Clone)]
pub struct AppState {
    pub config: Arc<Config>,
    pub db: database::DbPool,
    pub email: Arc<dyn auth::email::EmailSender + Send + Sync>,
    pub tools: Arc<tools::registry::ToolRegistry>,
    /// Bounds the number of simultaneous in-memory attachment decodes/uploads,
    /// so aggregate request-buffer memory stays bounded on the VM.
    pub uploads: Arc<tokio::sync::Semaphore>,
    /// Pending local-data tool requests (personal memory / conversation search)
    /// awaiting a result from the browser (Part 1 local-tool bridge).
    pub local_tools: Arc<chat::local_tool::LocalToolState>,
    /// Per-account login throttle (brute-force / credential-stuffing defence).
    pub login_throttle: Arc<auth::throttle::LoginThrottle>,
}

/// Run the application (used by the server binary). Loads config, initializes
/// the database, and serves until a shutdown signal.
pub async fn run() -> anyhow::Result<()> {
    let config = Config::load();
    init_tracing(&config);

    let db = database::init(&config.database.url).await?;
    database::run_migrations(&db).await?;
    usage::upgrade_parallel_defaults(&db, config.trial.max_concurrent_generations).await?;
    // Lightweight maintenance on each boot: WAL checkpoint + PRAGMA optimize.
    // (Full VACUUM to reclaim pages after a cleanup migration is operator-invoked.)
    let _ = database::run_maintenance(&db).await;

    let email = auth::email::build_sender(&config);
    let tools = Arc::new(tools::definitions::build_registry());
    let uploads = Arc::new(tokio::sync::Semaphore::new(
        config.upload.max_concurrent_uploads,
    ));

    let state = AppState {
        config: Arc::new(config),
        db,
        email,
        tools,
        uploads,
        local_tools: Arc::new(chat::local_tool::LocalToolState::default()),
        login_throttle: Arc::new(auth::throttle::LoginThrottle::new()),
    };

    let cors = build_cors(&state);
    let addr = state.config.bind_addr;
    let env = state.config.environment.as_str();
    // Wire the configured body limit (default 4 MiB). Without this, requests are
    // governed by axum's built-in 2 MB default and `max_body_bytes` would be dead
    // config. This bounds upload payloads and JSON bodies together.
    let body_limit_bytes = state.config.max_body_bytes as usize;
    // Captured before `state` is moved into the router below: the probe
    // scheduler needs its own handles.
    let probe_db = state.db.clone();
    let guest_cleanup_db = state.db.clone();
    let probe_config = state.config.clone();
    routes::releases::spawn_sync(state.db.clone());

    let app = Router::new()
        .merge(routes::api_router())
        .layer(axum::extract::DefaultBodyLimit::max(body_limit_bytes))
        // Defence in depth: catch a panic inside a handler and turn it into a 500
        // instead of letting it unwind a tokio task. axum's `catch_panic` feature
        // is not enabled, so this is a small hand-rolled equivalent.
        .layer(axum::middleware::from_fn(catch_panic_middleware))
        .layer(PropagateRequestIdLayer::x_request_id())
        .layer(SetRequestIdLayer::x_request_id(MakeRequestUuid))
        .layer(
            TraceLayer::new_for_http().make_span_with(|request: &axum::http::Request<_>| {
                // OAuth callback URLs carry short-lived authorization codes in
                // their query string; never include query parameters in logs.
                tracing::info_span!(
                    "http_request",
                    method = %request.method(),
                    path = %request.uri().path(),
                    version = ?request.version(),
                )
            }),
        )
        // Gzip ordinary JSON responses; tower-http's default predicate refuses to
        // compress `text/event-stream`, so the SSE chat stream is never buffered.
        .layer(tower_http::compression::CompressionLayer::new().gzip(true))
        .layer(cors)
        .with_state(state);

    tracing::info!(%addr, env, "Sing AI backend starting");

    // Background benchmarker: periodically probe every enabled model so Auto
    // routing can rank by measured strength/speed/reliability. Opt-in via
    // SING_AUTO_PROBE_ENABLED so it never costs credits unless the owner asks.
    if probe_config.auto_probe_enabled {
        let interval =
            std::time::Duration::from_secs(probe_config.auto_probe_interval_secs.max(60) as u64);
        tracing::info!(secs = interval.as_secs(), "auto probe scheduler enabled");
        auto_probe::spawn_scheduler(probe_db, probe_config.clone(), interval);
    }

    // Anonymous identities are server-side abuse-control records only. Remove
    // abandoned guests hourly; claimed accounts are protected by their role.
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(std::time::Duration::from_secs(3600));
        loop {
            ticker.tick().await;
            match auth::service::cleanup_expired_guests(
                &guest_cleanup_db,
                auth::now_unix(),
                30 * 24 * 3600,
            )
            .await
            {
                Ok(deleted) if deleted > 0 => {
                    tracing::info!(deleted, "expired guest identities removed")
                }
                Ok(_) => {}
                Err(error) => tracing::warn!(%error, "guest identity cleanup failed"),
            }
        }
    });

    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await?;
    Ok(())
}

/// Middleware that turns a panic inside a downstream handler into a clean 500
/// JSON response instead of letting it unwind and drop the connection (or, for a
/// blocking panic, abort the process). The panic payload is logged but never sent
/// to the client.
async fn catch_panic_middleware(
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    match std::panic::AssertUnwindSafe(next.run(req))
        .catch_unwind()
        .await
    {
        Ok(resp) => resp,
        Err(panic) => {
            let msg = if let Some(s) = panic.downcast_ref::<&str>() {
                (*s).to_string()
            } else if let Some(s) = panic.downcast_ref::<String>() {
                s.clone()
            } else {
                "unknown panic".to_string()
            };
            tracing::error!(panic = %msg, "request handler panicked; returning 500");
            errors::ApiError::internal().into_response()
        }
    }
}

fn init_tracing(config: &Config) {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| {
        if config.environment == config::Environment::Production {
            EnvFilter::new("sing_ai_backend=info,tower_http=info")
        } else {
            EnvFilter::new("sing_ai_backend=debug,tower_http=debug")
        }
    });
    tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_target(false)
        .compact()
        .init();
}

fn build_cors(state: &AppState) -> CorsLayer {
    let origins = state
        .config
        .allowed_origins
        .iter()
        .filter_map(|o| match axum::http::HeaderValue::from_str(o) {
            Ok(v) => Some(v),
            Err(_) => {
                tracing::warn!(origin = %o, "invalid CORS origin in config, ignoring");
                None
            }
        })
        .collect::<Vec<_>>();

    let allow_origin = tower_http::cors::AllowOrigin::list(origins);

    let methods = [
        axum::http::Method::GET,
        axum::http::Method::POST,
        axum::http::Method::PUT,
        axum::http::Method::PATCH,
        axum::http::Method::DELETE,
        axum::http::Method::OPTIONS,
    ];
    CorsLayer::new()
        .allow_origin(allow_origin)
        .allow_methods(methods)
        .allow_headers([
            axum::http::header::CONTENT_TYPE,
            axum::http::header::AUTHORIZATION,
        ])
        .allow_credentials(true)
        .max_age(std::time::Duration::from_secs(600))
}

async fn shutdown_signal() {
    let ctrl_c = async {
        tokio::signal::ctrl_c()
            .await
            .expect("failed to install Ctrl+C handler");
    };

    #[cfg(unix)]
    let terminate = async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("failed to install signal handler")
            .recv()
            .await;
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    tracing::info!("shutdown signal received");
}
