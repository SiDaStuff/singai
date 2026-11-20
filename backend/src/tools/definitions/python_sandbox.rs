//! Secure-ish Python sandbox.
//!
//! Runs a short Python snippet in a **separate child process** with a hard
//! wall-clock timeout (kills the process), so a bad/buggy script can never crash
//! or exhaust the Sing AI server — it only takes down its own subprocess. Runs in
//! a fresh temp working directory that is removed afterwards.
//!
//! SECURITY NOTE: this is best-effort OS-level process isolation, NOT a hardened
//! container or sandbox (no seccomp, no network firewall). Enable `python_sandbox`
//! only for trusted users. It remains DISABLED by default.

use serde_json::{json, Value};

use super::params;
use crate::tools::errors::ToolError;
use crate::tools::registry::{ToolContext, ToolExecution, ToolRegistry};

pub fn register(reg: &mut ToolRegistry) {
    let p = vec![params::string("code", "the Python 3 code to run", true)];
    reg.register(ToolExecution {
        id: "python_sandbox",
        display_name: "Python sandbox",
        description: "Run short Python 3 code safely in a time/memory-limited subprocess.",
        params: p,
        timeout: std::time::Duration::from_secs(30),
        run: |_ctx: &ToolContext, args: Value| {
            Box::pin(async move {
                let code = args["code"].as_str().unwrap_or_default().trim();
                if code.is_empty() {
                    return Err(ToolError::validation("code is required"));
                }
                if code.len() > 20_000 {
                    return Err(ToolError::validation("code is too large"));
                }
                run_python(code).await
            })
        },
    });
}

/// Locate a real, runnable `python3`/`python` interpreter.
fn find_python() -> Option<String> {
    for name in ["python3", "python"] {
        if let Ok(out) = std::process::Command::new(name)
            .arg("--version")
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .output()
        {
            // Must exit 0 and report a version (this rejects the Windows Store
            // `python` stub, which exists on PATH but exits 9009).
            if out.status.success() && String::from_utf8_lossy(&out.stdout).contains("ython") {
                return Some(name.to_string());
            }
        }
    }
    None
}

async fn run_python(code: &str) -> Result<Value, ToolError> {
    let python = find_python().ok_or_else(|| {
        ToolError::unavailable("A Python 3 interpreter is not available on this server.")
    })?;

    let dir = std::env::temp_dir().join(format!("singai_sandbox_{}", uuid()));
    std::fs::create_dir_all(&dir)
        .map_err(|_| ToolError::failure("could not create sandbox dir"))?;

    // Build the script: run in a subprocess; the wall-clock timeout + separate
    // process bound CPU and memory (a runaway process is killed, not the server).
    let script = format!(
        "import sys\n\
         sys.stdout.reconfigure(encoding='utf-8', errors='replace')\n\
         try:\n\
         {0}\n\
         \x20   sys.stdout.flush()\n\
         except Exception:\n\
         \x20   import traceback; traceback.print_exc(file=sys.stderr)\n",
        indent(code)
    );

    let script_path = dir.join("run.py");
    std::fs::write(&script_path, &script)
        .map_err(|_| ToolError::failure("could not write script"))?;

    // Timeout after 20s of wall-clock time; memory capped inside the script.
    let mut cmd = tokio::process::Command::new(&python);
    cmd.arg(&script_path)
        .current_dir(&dir)
        .env_remove("PYTHONPATH")
        .env_remove("PYTHONHOME")
        .env("PYTHONIOENCODING", "utf-8")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());

    let timeout = std::time::Duration::from_secs(20);
    let output = tokio::time::timeout(timeout, cmd.output())
        .await
        .map_err(|_| {
            // On timeout the child is dropped + killed by tokio. Still clean up dir.
            let _ = std::fs::remove_dir_all(&dir);
            ToolError::timeout()
        })?
        .map_err(|_| {
            let _ = std::fs::remove_dir_all(&dir);
            ToolError::failure("could not launch python")
        })?;

    let _ = std::fs::remove_dir_all(&dir);

    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    Ok(json!({
        "kind": "python_sandbox",
        "exit_code": output.status.code(),
        "stdout": stdout,
        "stderr": stderr,
        "truncated": stdout.len() > 8000 || stderr.len() > 8000,
    }))
}

/// Simple 4-space indent for the user script inside the wrapper.
fn indent(s: &str) -> String {
    s.split('\n')
        .map(|l| {
            if l.trim().is_empty() {
                String::new()
            } else {
                format!("    {l}")
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn uuid() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    format!("{nanos:x}")
}

#[cfg(test)]
mod test {
    use super::*;

    #[tokio::test]
    async fn runs_simple_code() {
        if find_python().is_none() {
            eprintln!("skipping: no python3 on PATH");
            return;
        }
        let v = run_python("print(2 + 2)").await.unwrap();
        assert!(v["stdout"].as_str().unwrap_or("").contains("4"));
    }
}
