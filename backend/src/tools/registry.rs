//! The tool registry: a closed set of tools that may execute.
//!
//! There is no generic "call a function by name" path. A model can only invoke a
//! tool that has been explicitly registered here. All execution goes through
//! [`ToolRegistry::execute`] which validates args, enforces permissions, bounds
//! the call count per turn, applies a timeout, and records usage.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;
use sqlx::SqlitePool;

use super::errors::ToolError;
use crate::config::Config;

use futures::future::BoxFuture;

/// Everything a tool needs to do its work. Populated per-request.
#[derive(Clone)]
pub struct ToolContext {
    pub db: SqlitePool,
    pub config: Arc<Config>,
    pub user_id: i64,
    pub conversation_id: i64,
    /// Optional inferred timezone offset in minutes east of UTC (for date/time).
    pub tz_offset_minutes: Option<i64>,
    /// Attachments for the **current in-flight turn only**, held in RAM so tools
    /// (e.g. file_analysis) can process them without ever persisting bytes.
    /// Empty for independent tool executions with no attached file.
    pub turn_attachments: Arc<Vec<crate::chat::stream::GenerateAttachment>>,
    /// Subagent orchestration (Phase 4C): set when the running model/turn supports
    /// delegation. The `delegate_to_agent` tool reads this to run nested,
    /// isolated, bounded inferences. `None` when delegation is unavailable.
    pub subagents: Option<Arc<crate::subagent::SubagentRunner>>,
}

impl ToolContext {
    pub fn new(db: SqlitePool, config: Arc<Config>, user_id: i64, conversation_id: i64) -> Self {
        ToolContext {
            db,
            config,
            user_id,
            conversation_id,
            tz_offset_minutes: None,
            turn_attachments: Arc::new(Vec::new()),
            subagents: None,
        }
    }
}

/// One registered, executable tool.
pub struct ToolExecution {
    pub id: &'static str,
    pub display_name: &'static str,
    pub description: &'static str,
    pub params: Vec<super::schemas::Param>,
    pub timeout: Duration,
    /// The actual server-side implementation. `args` are already validated.
    pub run: for<'a> fn(&'a ToolContext, Value) -> BoxFuture<'a, Result<Value, ToolError>>,
}

/// The result of attempting to run a proposed tool call.
pub struct ToolRunResult {
    /// Present when the tool executed and produced a value.
    pub result: Option<Value>,
    /// Present when the call was rejected (validation / permission / timeout).
    pub rejected: Option<ToolError>,
}

/// Tool-call accounting. Isolated callers can opt into a finite budget; the
/// main chat turn is unbounded and finishes only at the provider's clean stop.
pub struct TurnBudget {
    pub max_calls: Option<usize>,
    pub used: usize,
}

impl TurnBudget {
    pub fn new(max_calls: usize) -> Self {
        TurnBudget {
            max_calls: Some(max_calls),
            used: 0,
        }
    }

    pub fn unlimited() -> Self {
        TurnBudget {
            max_calls: None,
            used: 0,
        }
    }

    pub fn available(&self) -> bool {
        self.max_calls.is_none_or(|max| self.used < max)
    }

    pub fn record_call(&mut self) {
        self.used = self.used.saturating_add(1);
    }
}

/// Registry of statically-registered tools.
pub struct ToolRegistry {
    tools: HashMap<&'static str, Arc<ToolExecution>>,
    /// Cache of global enabled-state loaded from the DB (tool_id -> enabled).
    enabled: Mutex<HashMap<String, bool>>,
    enabled_loaded: std::sync::atomic::AtomicBool,
}

impl ToolRegistry {
    pub fn new() -> Self {
        ToolRegistry {
            tools: HashMap::new(),
            enabled: Mutex::new(HashMap::new()),
            enabled_loaded: std::sync::atomic::AtomicBool::new(false),
        }
    }

    /// Register a tool. Later registrations overwrite the same id.
    pub fn register(&mut self, tool: ToolExecution) {
        self.tools.insert(tool.id, Arc::new(tool));
    }

    pub fn get(&self, id: &str) -> Option<Arc<ToolExecution>> {
        self.tools.get(id).cloned()
    }

    /// All registered tool definitions (no secrets, no user args).
    pub fn definitions(&self) -> impl Iterator<Item = &Arc<ToolExecution>> {
        self.tools.values()
    }

    /// The JSON schema for a tool's arguments.
    pub fn schema(&self, id: &str) -> Option<Value> {
        let tool = self.tools.get(id)?;
        Some(super::schemas::schema_from_params(&tool.params))
    }

    /// Validate args for a tool; returns the validated, default-filled args.
    pub fn validate(&self, id: &str, args: &Value) -> Result<Value, ToolError> {
        let tool = self
            .tools
            .get(id)
            .ok_or_else(|| ToolError::unavailable("unknown tool"))?;
        super::schemas::validate_args(args, &tool.params)
    }

    /// Whether a tool is registered (exists), regardless of enable state.
    pub fn exists(&self, id: &str) -> bool {
        self.tools.contains_key(id)
    }

    /// Whether a tool is globally enabled, consulting the DB (cached).
    pub async fn is_enabled(&self, db: &SqlitePool, id: &str) -> Result<bool, ToolError> {
        if !self.tools.contains_key(id) {
            return Ok(false);
        }
        super::support::load_tool_states(db, &self.enabled_loaded, &self.enabled).await;
        let enabled = self.enabled.lock().unwrap().get(id).copied();
        // A tool with NO `tools` row is treated as DISABLED, not enabled. Defaulting
        // to "on" meant any newly registered tool was silently offered to every
        // model before an admin had reviewed it — which is how the always-failing
        // stubs (`document_creation`, `python_sandbox`) reached the model. Every
        // registered tool now ships an explicit seed row (see migration 0026).
        Ok(enabled.unwrap_or(false))
    }

    /// Refresh the cached global enable-map from the DB. Must be called after an
    /// admin toggles a tool so the kill-switch takes effect immediately instead of
    /// only after a process restart (the cache loads once and otherwise never
    /// refreshes).
    pub async fn reload_tool_states(&self, db: &SqlitePool) {
        super::support::reload_tool_states(db, &self.enabled_loaded, &self.enabled).await;
    }

    /// Execute a validated tool with a timeout, honoring the per-turn budget.
    pub async fn execute(
        &self,
        ctx: &ToolContext,
        id: &str,
        args: &Value,
        budget: &mut TurnBudget,
    ) -> Result<ToolRunResult, ToolError> {
        if !budget.available() {
            return Ok(ToolRunResult {
                result: None,
                rejected: Some(ToolError::failure(
                    "Too many tool calls in this turn already.",
                )),
            });
        }
        let tool = self
            .tools
            .get(id)
            .ok_or_else(|| ToolError::unavailable("unknown tool"))?;
        let validated = super::schemas::validate_args(args, &tool.params)?;
        // Budget accounting is owned by `run_tool_call` (it counts every attempt,
        // including validation/permission failures). `execute` must NOT also
        // increment, or successful calls would be double-counted.

        super::usage::start(&ctx.db, ctx.user_id, id).await;
        let run = tool.run;
        let outcome = tokio::time::timeout(tool.timeout, run(ctx, validated)).await;

        match outcome {
            Ok(Ok(value)) => {
                super::usage::finish(&ctx.db, ctx.user_id, id, "completed", None).await;
                Ok(ToolRunResult {
                    result: Some(value),
                    rejected: None,
                })
            }
            Ok(Err(e)) => {
                super::usage::finish(&ctx.db, ctx.user_id, id, "failed", Some(&e.message)).await;
                Ok(ToolRunResult {
                    result: None,
                    rejected: Some(e),
                })
            }
            Err(_) => {
                super::usage::finish(&ctx.db, ctx.user_id, id, "failed", Some("timeout")).await;
                Ok(ToolRunResult {
                    result: None,
                    rejected: Some(ToolError::timeout()),
                })
            }
        }
    }
}

impl Default for ToolRegistry {
    fn default() -> Self {
        Self::new()
    }
}
