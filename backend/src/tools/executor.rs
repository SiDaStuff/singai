//! Tool-call orchestration.
//!
//! Provides a single entry point the chat layer uses to run a model-proposed
//! tool call: validate arguments, check permissions (global + per-user), bound
//! the per-turn budget, execute with a timeout, and return a structured result.
//! The model is never allowed to call an unregistered or unpermitted tool.

use serde_json::Value;

use super::errors::ToolError;
use super::registry::{ToolContext, ToolRegistry, TurnBudget};

/// Run one model-proposed tool call.
///
/// Returns either a completed result, a rejected reason (validation/permission/
/// timeout), or — when the turn budget is exhausted — a rejection telling the
/// model to stop proposing tools.
pub async fn run_tool_call(
    registry: &ToolRegistry,
    ctx: &ToolContext,
    tool_id: &str,
    args: &Value,
    budget: &mut TurnBudget,
) -> Result<Value, ToolError> {
    if !budget.available() {
        return Err(ToolError::failure(
            "Too many tool calls in this turn already. Stop and answer.",
        ));
    }

    // Count EVERY attempted call here — this is the single authoritative budget
    // increment, so calls that fail validation or permission (before reaching
    // `registry.execute`) still count and the caller's loop always terminates.
    budget.used += 1;

    // Registration + validation.
    let validated = registry.validate(tool_id, args)?;

    // Permission: global enabled + per-user access (server-authoritative).
    let exists = registry.exists(tool_id);
    let globally_enabled = registry.is_enabled(&ctx.db, tool_id).await?;
    let permitted =
        super::permissions::user_may_use(&ctx.db, exists, globally_enabled, ctx.user_id, tool_id)
            .await?;
    if !permitted {
        return Err(ToolError::unavailable(
            "You don't have permission to use this tool.",
        ));
    }

    // Execute (registry.execute honour the budget + timeout + usage accounting).
    let outcome = registry.execute(ctx, tool_id, &validated, budget).await?;

    match (outcome.result, outcome.rejected) {
        (Some(v), _) => Ok(v),
        (None, Some(rej)) => Err(rej),
        (None, None) => Err(ToolError::failure("tool returned no result")),
    }
}

/// The JSON schema map (tool_id -> schema) exposed to models that support function
/// calling. Only tools the user is permitted to use are included.
pub async fn permitted_schemas(registry: &ToolRegistry, ctx: &ToolContext) -> Vec<(String, Value)> {
    let mut out = Vec::new();
    // The exclusive `end_turn` control signal is the model's own finality
    // declaration. It is not a user-gated capability: a tool-capable model must
    // always be able to call it to end its turn (the loop intercepts it and
    // never executes it as a normal tool). It is always included when the
    // registry has it.
    if let Some(schema) = registry.schema(crate::tools::definitions::end_turn::END_TURN_TOOL) {
        out.push((crate::tools::definitions::end_turn::END_TURN_TOOL.to_string(), schema));
    }
    for def in registry.definitions() {
        let exists = registry.exists(def.id);
        let enabled = registry
            .is_enabled(&ctx.db, def.id)
            .await
            .unwrap_or_default();
        if !enabled {
            continue;
        }
        // Infrastructure gate: a tool whose backing service isn't configured on
        // this deployment is not offered at all. Otherwise the model calls it,
        // gets "not configured", and wastes a turn. web_search needs a Tavily key;
        // weather always works (Open-Meteo needs no key) so it is not gated.
        if def.id == "web_search" && !web_search_configured(ctx) {
            continue;
        }
        if def.id == "search_attachments" && !search_attachments_configured(ctx).await {
            continue;
        }
        if let Ok(true) =
            super::permissions::user_may_use(&ctx.db, exists, enabled, ctx.user_id, def.id).await
        {
            // Skip if already added (e.g. end_turn).
            if out.iter().any(|(id, _)| id == def.id) {
                continue;
            }
            if let Some(schema) = registry.schema(def.id) {
                out.push((def.id.to_string(), schema));
            }
        }
    }
    out
}

/// Whether web search has a usable Tavily key: the process config (the tool's
/// own `effective_config` only overrides budgets, not the key, so checking the
/// base config is sufficient and cheap).
fn web_search_configured(ctx: &ToolContext) -> bool {
    ctx.config
        .tavily
        .api_key
        .as_deref()
        .is_some_and(|k| !k.trim().is_empty())
}

/// Whether the embedding pipeline is configured (the admin-set embedding model
/// + key in app_config). Reads the DB since the admin can change it at runtime.
async fn search_attachments_configured(ctx: &ToolContext) -> bool {
    crate::embedding::embedding_configured(&ctx.db, &ctx.config).await
}
