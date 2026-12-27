//! Provider abstraction and registry.
//!
//! See [`traits`] for the interface and each submodule for concrete adapters.

pub mod credentials;
pub mod endpoints;
pub mod freeinference;
pub mod logfare;
pub mod mock;
pub mod rotate;
mod tool_notice;
pub(crate) mod tool_progress;
pub mod traits;

use std::collections::HashMap;
use std::sync::Arc;

pub use traits::{
    ChatCompletion, ChatMessage, ChatRequest, ChatRole, Provider, ProviderBox, ProviderRegistry,
};

use crate::config::{Config, Environment};

/// Build the provider registry for the given configuration.
///
/// Provider rules:
///   * **Mock** — development only; keeps automated tests deterministic.
///   * **Logfare** — owner-authorized, development-only, single API key. Active
///     when `LOGFARE_API_KEY` is set; designed for private owner testing only, not
///     shared multi-user inference. When no key is set in development, `logfare`
///     falls back to the mock so the trial chat still works.
///   * **FreeInference** — owner-authorized, development-only, single API key.
///     Active when `FREEINFERENCE_API_KEY` is set; otherwise not registered.
///
/// In production the mock is never registered and live Logfare/FreeInference are
/// only active if the owner explicitly configured a key (still owner-only).
///
/// This is the environment-only path (used by tests and the admin CLI). The
/// server uses [`build_registry_db`], which layers admin-managed endpoints on top.
pub fn build_registry(config: &Config) -> ProviderRegistry {
    let mut reg = HashMap::new();

    // Mock provider — development only, always available for automated tests.
    if config.environment == Environment::Development {
        let mock = Arc::new(mock::MockProvider::new(true)) as ProviderBox;
        reg.insert("mock".to_string(), mock);
    }

    // Logfare: real adapter when an owner key is configured, else (dev) mock.
    if let Some(api_key) = config.logfare.api_key.as_deref() {
        if !api_key.is_empty() {
            let logfare = Arc::new(logfare::OpenAiCompatProvider::logfare(
                api_key.to_string(),
                config.logfare.base_url.clone(),
                config.logfare.default_model.clone(),
            )) as ProviderBox;
            reg.insert("logfare".to_string(), logfare);
        }
    } else if config.environment == Environment::Development {
        // No owner key: `logfare/auto` is served by the mock in dev only.
        let mock = Arc::new(mock::MockProvider::new(true)) as ProviderBox;
        reg.insert("logfare".to_string(), mock);
    }

    // FreeInference: real adapter only when the owner configured a key. There is
    // deliberately no mock fallback — it stays unavailable until a key is set.
    if let Some(api_key) = config.freeinference.api_key.as_deref() {
        if !api_key.is_empty() {
            let freeinference = Arc::new(logfare::OpenAiCompatProvider::freeinference(
                api_key.to_string(),
                config.freeinference.base_url.clone(),
                config.freeinference.default_model.clone(),
            )) as ProviderBox;
            reg.insert("freeinference".to_string(), freeinference);
        }
    }

    reg
}

/// Build the registry from environment plus database-backed admin endpoint
/// settings. Database rows win for any endpoint they define; the environment is
/// only a fallback for the two built-in endpoints before a row exists.
pub async fn build_registry_db(config: &Config, db: &crate::database::DbPool) -> ProviderRegistry {
    endpoints::build_registry(config, db).await
}
