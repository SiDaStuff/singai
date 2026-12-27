//! `run_python` — run a short Python snippet in the BROWSER via
//! Pyodide (WebAssembly). Each invocation gets a fresh isolated worker with
//! a bundled interpreter. Optional packages require a network connection.
//!
//! This is a local-only tool: it is registered here so the model knows its
//! schema, but execution happens client-side in `frontend/src/lib/localTools.ts`
//! (and its workspace twin) via the normal `client_tool_request` bridge.

use serde_json::Value;

use super::params;
use crate::tools::errors::ToolError;
use crate::tools::registry::{ToolContext, ToolExecution, ToolRegistry};
use crate::tools::schemas::{Param, ParamType};

pub fn register(reg: &mut ToolRegistry) {
    let mut params = vec![
        params::string("code", "Python 3 code to run", true),
        params::strings(
            "packages",
            "optional PyPI packages to install with micropip (max 5)",
            false,
        ),
        params::integer(
            "timeout_seconds",
            "execution time limit in seconds (1-60; default 20)",
            false,
            20,
        ),
        params::integer(
            "max_output_chars",
            "combined stdout/stderr limit (1000-20000; default 8000)",
            false,
            8000,
        ),
    ];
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
            "additionalProperties": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "name": { "type": "string" },
                    "mime": { "type": "string" },
                    "text": { "type": "string" },
                    "data_url": { "type": "string" }
                }
            }
        })),
    });
    reg.register(ToolExecution {
        id: "run_python",
        display_name: "Run Python",
        description:
            "Run Python 3 in local Pyodide. Optional packages install from PyPI with micropip (max 5; package installation needs network access). Execution accepts model-set timeout_seconds (1-60, default 20) and max_output_chars (1000-20000, default 8000). Uploaded extractable files are available as uploads keyed by filename and files_by_id keyed by attachment id; entries include id, name, mime, and text. Current conversation artifacts are available read-only as complete text in artifacts keyed by filename. Check omitted_artifacts for filenames that did not fit the combined 4 MiB UTF-8 limit. Use known attachment ids to select files. Call singai_render_png(base64_string) to render a PNG inline. No general filesystem or shell access.",
        params,
        timeout: std::time::Duration::from_secs(60),
        run: |_ctx: &ToolContext, _args: Value| {
            Box::pin(async move {
                Err(ToolError::unavailable(
                    "run_python is a browser-side tool. It runs via the local tool bridge in the web, desktop or Android app, not on the server.",
                ))
            })
        },
    });
}
