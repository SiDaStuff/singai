//! `end_turn` — the agent's explicit "I have finished answering" signal.
//!
//! This is the ONLY mechanism by which a tool-capable agent turn is allowed to
//! end on its own. The main tool loop no longer guesses finality from prose
//! heuristics (punctuation/length): a pass that stops writing without calling
//! `end_turn` is treated as *paused mid-task*, and the loop nudges the model to
//! either continue with another tool call or call `end_turn` when it is truly
//! done. This removes the "it wants to continue but just ends" bug while
//! keeping the loop safe: the model itself decides when to stop, bounded by the
//! turn's tool budget and the no-progress safety cap — never by ambivalent text
//! analysis.
//!
//! The tool takes no arguments, is exclusive (the model must call it alone —
//! when it appears alongside other tool calls, only `end_turn` runs and the
//! turn ends), and never executes anything server-side. Subagents do NOT get it:
//! they return their text and the main agent decides whether to keep working.

use serde_json::{json, Value};

use crate::tools::errors::ToolError;
use crate::tools::registry::{ToolContext, ToolExecution, ToolRegistry};

/// The tool id the main loop recognizes as the exclusive end-of-turn signal.
pub const END_TURN_TOOL: &str = "end_turn";

pub fn register(reg: &mut ToolRegistry) {
    reg.register(ToolExecution {
        id: END_TURN_TOOL,
        display_name: "End turn",
        description:
            "Call this EXACTLY when you have completely finished answering the user's request \
             and do NOT need to call any more tools. It is a no-op signal that ends the turn; \
             never call it while work remains. If you still want to continue investigating, \
             building, or refining, call the next tool instead — the turn stays open until you \
             decide to end it. Do not call it alongside other tools.",
        params: Vec::new(),
        timeout: std::time::Duration::from_secs(5),
        run: |_ctx: &ToolContext, _args: Value| {
            Box::pin(async move { Ok(json!({ "ended": true })) })
        },
    });
}

/// True when this is the exclusive end-turn signal (the loop must break).
pub fn is_end_turn(tool_id: &str) -> bool {
    tool_id == END_TURN_TOOL
}

/// A registry-level guard: `end_turn` can never be executed as a normal tool.
pub fn block_end_turn(tool_id: &str) -> Result<(), ToolError> {
    if is_end_turn(tool_id) {
        Err(ToolError::validation(
            "end_turn is an exclusive control signal and cannot be run as a tool.",
        ))
    } else {
        Ok(())
    }
}