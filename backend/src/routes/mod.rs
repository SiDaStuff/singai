//! HTTP routes.

pub mod admin;
pub mod auth;
mod auth_guard;
pub mod chat;
pub mod feedback;
pub mod meta;
pub mod releases;
pub mod tools;

use axum::Router;

use crate::AppState;

/// Assemble the full API router.
pub fn api_router() -> Router<AppState> {
    Router::new()
        .merge(auth::router())
        .merge(chat::router())
        .merge(feedback::router())
        .merge(admin::router())
        .merge(tools::router())
        .merge(meta::router())
        .merge(releases::router())
}
