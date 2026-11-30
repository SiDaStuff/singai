//! Permission modes for the desktop agent.
//!
//! Four modes govern what the AI may do to the opened project:
//!   * Plan    — audit only: the agent may read/search/list but never write,
//!               edit, delete, or run commands.
//!   * Ask     — every mutating action (file edit/create/delete, command
//!               execution) requires an explicit user approval.
//!   * Auto    — file edits inside the workspace are allowed; every command
//!               is checked by a safety classifier and blocked when it is
//!               destructive or clearly dangerous; borderline commands still
//!               ask.
//!   * YOLO    — everything auto-approved (the user accepts full risk).

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentMode {
    Plan,
    Ask,
    Auto,
    Yolo,
}

impl AgentMode {
    /// Parse the frontend mode string, defaulting to Ask (safest interactive mode).
    pub fn parse(value: Option<&str>) -> Self {
        match value.map(|v| v.to_ascii_lowercase()).as_deref() {
            Some("plan") => AgentMode::Plan,
            Some("auto") => AgentMode::Auto,
            Some("yolo") => AgentMode::Yolo,
            _ => AgentMode::Ask,
        }
    }

    #[allow(dead_code)]
    pub fn allows_edit(&self) -> bool {
        !matches!(self, AgentMode::Plan)
    }

    /// Whether a command may run without user confirmation in this mode.
    /// Ask mode never runs commands unattended; Plan never runs them at all.
    pub fn auto_approves_commands(&self) -> bool {
        matches!(self, AgentMode::Auto | AgentMode::Yolo)
    }

    pub fn allows_commands_at_all(&self) -> bool {
        !matches!(self, AgentMode::Plan)
    }
}

/// Risk classification assigned by the command safety checker.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Risk {
    /// Safe to run unattended in Auto mode (build, test, git status, ...).
    Safe,
    /// Requires explicit approval in Auto mode (mutating git, installs, ...).
    Elevated,
    /// Refused outright in Auto mode; must go through Ask approval at minimum.
    Dangerous,
}

impl Risk {
    #[allow(dead_code)]
    pub fn parse(value: &str) -> Self {
        match value {
            "elevated" => Risk::Elevated,
            "dangerous" => Risk::Dangerous,
            _ => Risk::Safe,
        }
    }
}
