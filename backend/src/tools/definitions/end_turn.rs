//! Compatibility guard for the retired `end_turn` tool.
//!
//! Tool calls request work; they cannot end a turn or discard sibling calls.
//! Finality comes from a clean provider completion with no pending tool calls.
//! Keep the name/guard so stale or hallucinated calls receive a useful error.

use crate::tools::errors::ToolError;

pub const END_TURN_TOOL: &str = "end_turn";

pub fn is_end_turn(tool_id: &str) -> bool {
    tool_id == END_TURN_TOOL
}

pub fn block_end_turn(tool_id: &str) -> Result<(), ToolError> {
    if is_end_turn(tool_id) {
        Err(ToolError::validation(
            "end_turn is not available. Continue any remaining work, then provide your final answer \
             and finish normally through the endpoint without calling a stop tool.",
        ))
    } else {
        Ok(())
    }
}
