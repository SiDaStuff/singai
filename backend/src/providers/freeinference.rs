//! FreeInference provider adapter — OpenAI-compatible Bearer API-key inference.
//!
//! FreeInference is an OpenAI-compatible chat-completions endpoint, so it is
//! driven by the **shared** OpenAI-compatible provider adapter in [`crate::providers::logfare`]
//! (see [`OpenAiCompatProvider::freeinference`]). This module keeps the provider
//! name/path stable and documents the developer-only, single-owner scope.
//!
//! Scope: development-only, **single-owner** private testing, exactly like
//! Logfare. A single `FREEINFERENCE_API_KEY` is read exclusively in the Rust
//! backend and used with `Authorization: Bearer <key>`. It is never exposed to
//! the frontend, included in logs, surfaced in errors, or placed in responses.
//!
//! Multi-user shared-key inference is intentionally disabled. Live inference
//! only runs when the owner has set a genuinely authorized key. There is no mock
//! fallback for FreeInference — it stays unavailable until a key is configured.

// The concrete provider type and implementation live in the shared adapter
// module; re-export here so `providers::freeinference::FreeInferenceProvider`
// remains the canonical path even though the logic is shared.
pub use crate::providers::logfare::OpenAiCompatProvider as FreeInferenceProvider;
