//! Tool execution and validation errors.
//!
//! These are surfaced in a shape the frontend can display without ever leaking
//! backend credentials or internal details.

use crate::errors::ApiError;

/// A normalized tool error.
#[derive(Debug, Clone)]
pub struct ToolError {
    pub code: String,
    pub message: String,
    /// `true` when the tool is configured but not currently usable (e.g. a missing
    /// provider key). The frontend shows it as "unavailable" rather than an error.
    pub unavailable: bool,
}

impl ToolError {
    pub fn failure(message: impl Into<String>) -> Self {
        ToolError {
            code: "tool_error".into(),
            message: message.into(),
            unavailable: false,
        }
    }
    pub fn unavailable(message: impl Into<String>) -> Self {
        ToolError {
            code: "unavailable".into(),
            message: message.into(),
            unavailable: true,
        }
    }
    pub fn validation(message: impl Into<String>) -> Self {
        ToolError {
            code: "validation_error".into(),
            message: message.into(),
            unavailable: false,
        }
    }
    pub fn timeout() -> Self {
        ToolError::failure("The tool timed out before it could finish.")
    }
}

impl std::fmt::Display for ToolError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for ToolError {}

impl From<ToolError> for ApiError {
    fn from(e: ToolError) -> Self {
        if e.unavailable {
            ApiError::forbidden(e.message)
        } else {
            // A failed tool call is a safe, user-visible message; never bubble up
            // internal stack traces or credentials.
            ApiError::new(axum::http::StatusCode::BAD_REQUEST, "tool_error", e.message)
        }
    }
}
