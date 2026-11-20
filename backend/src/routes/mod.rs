//! HTTP routes.

pub mod admin;
pub mod auth;
pub mod chat;
pub mod meta;
pub mod tools;

use axum::Router;

use crate::AppState;

/// Assemble the full API router.
pub fn api_router() -> Router<AppState> {
    Router::new()
        .merge(auth::router())
        .merge(chat::router())
        .merge(admin::router())
        .merge(tools::router())
        .merge(meta::router())
}
