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
use crate::tools::errors::ToolError;
use crate::tools::registry::{ToolContext, ToolExecution, ToolRegistry};

pub fn register(reg: &mut ToolRegistry) {
    reg.register(ToolExecution {
        id: "run_python_browser",
        display_name: "Run Python (in browser)",
        description:
            "Run a short Python 3 snippet IN THE BROWSER via Pyodide (WebAssembly). The code runs \
             locally on the user's device with no network access and is never sent to a server, so \
             it is private and needs no server-side sandbox. First call loads Pyodide (~10MB) and \
             may take a few seconds; later calls are fast. Returns the printed stdout and stderr. \
             Use this for computation, data transformations, and quick math that would be clearer in \
             Python. Do not use it for filesystem, network, or long-running daemons — it is a \
             sandboxed interpreter. Standard python libs are available; pip installs are not.",
        params: vec![params::string("code", "the Python 3 code to run (prints go to stdout)", true)],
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
