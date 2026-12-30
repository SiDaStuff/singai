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

pub fn register(reg: &mut ToolRegistry) {
    let params = vec![
        params::string("code", "Python 3 code to run", true),
        params::strings("packages", "Optional PyPI packages installed with micropip. Pure Python and Pyodide-compatible wheels are supported. Package setup needs a connection.", false),
        params::integer("timeout_seconds", "Execution time budget in seconds, 1-600, default 60. Runtime startup and installation have separate deadlines.", false, 60),
    ];
    reg.register(ToolExecution {
        id: "run_python",
        display_name: "Run Python",
        description:
            "Run Python 3 in an isolated local Pyodide filesystem on web, desktop or Android. Original uploaded bytes are mounted under /uploads. files_by_id maps upload IDs to metadata including name, mime, size and path. upload_paths maps filenames to paths. Use open(path, 'rb') or pathlib.Path(path).read_bytes() for MP3, images, archives and any binary file. uploads retains decoded UTF-8 text for compatible files. Conversation artifacts are mounted under /artifacts, with artifact_paths and full text artifacts available. Print output without an application character cap. Write deliverables under /outputs (including subfolders), or call singai_export_file(path, name=None) to copy an existing local file into /outputs. Output files are saved as downloadable artifacts and returned as names and sizes, never base64 in the model prompt. Use singai_render_png(base64_string) for inline PNGs. No access to the device filesystem or shell. Native executables and packages without compatible wheels are unavailable. Inspect installed codec support before promising media conversion.",

        params,
        timeout: std::time::Duration::from_secs(750),
        run: |_ctx: &ToolContext, _args: Value| {
            Box::pin(async move {
                Err(ToolError::unavailable(
                    "run_python is a browser-side tool. It runs via the local tool bridge in the web, desktop or Android app, not on the server.",
                ))
            })
        },
    });
}
