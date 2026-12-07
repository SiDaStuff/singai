//! `run_python_browser` — run a short Python snippet in the BROWSER via
//! Pyodide (WebAssembly). The code never leaves the user's machine — it executes
//! in the webview with no network access — so it is private and needs no server
//! sandbox. Loads Pyodide lazily from its CDN on first use.
//!
//! This is a local-only tool: it is registered here so the model knows its
//! schema, but execution happens client-side in `frontend/src/lib/localTools.ts`
//! (and its workspace twin) via the normal `client_tool_request` bridge.

use serde_json::Value;

use super::params;
use crate::tools::schemas::{Param, ParamType};
use crate::tools::errors::ToolError;
use crate::tools::registry::{ToolContext, ToolExecution, ToolRegistry};

pub fn register(reg: &mut ToolRegistry) {
    let mut params = vec![params::string(
        "code",
        "the Python 3 code to run (prints go to stdout)",
        true,
    )];
    // The backend adds this hidden param (never shown to the model) so the
    // browser-side executor receives the current turn's uploaded text files.
    params.push(Param {
        name: "_attachments",
        ty: ParamType::Json,
        description: "internal: uploaded file texts for this turn (keyed by filename). Not a user-facing argument.",
        required: false,
        default: None,
        custom_schema: Some(serde_json::json!({
            "type": "object",
            "additionalProperties": { "type": "string" }
        })),
    });
    reg.register(ToolExecution {
        id: "run_python_browser",
        display_name: "Run Python (in browser)",
        description:
            "Run a short Python 3 snippet IN THE BROWSER via Pyodide (WebAssembly). The code runs \
             locally on the user's device with no network access and is never sent to a server, so \
             it is private and needs no server-side sandbox. First call loads Pyodide (~10MB) and \
             may take a few seconds; later calls are fast. Returns the printed stdout and stderr. \
             Use this for computation, data transformations, and quick math that would be clearer in \
             Python. If files were uploaded this turn, their extracted text is available in the \
             `uploads` dict (keyed by filename: str) for analysis/transformation. To render an \
             inline image (e.g. a chart), produce a PNG and call `singai_render_png(<base64>)` — the \
             result is shown inline in the chat. Do not use it for filesystem, network, or \
             long-running daemons — it is a sandboxed interpreter. Standard python libs are \
             available; pip installs are not.",
        params,
        timeout: std::time::Duration::from_secs(60),
        run: |_ctx: &ToolContext, _args: Value| {
            Box::pin(async move {
                Err(ToolError::unavailable(
                    "run_python_browser is a browser-side tool. It runs via the local tool bridge in the web/desktop app, not on the server.",
                ))
            })
        },
    });
}
