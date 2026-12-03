//! Minimal Model Context Protocol (MCP) CLIENT for the Workspace desktop app.
//!
//! Speaks MCP over stdio: the user configures one or more MCP servers (a name + a
//! command to launch the server), this module spawns each as a child process,
//! completes the `initialize` handshake, lists its tools, and routes `tools/call`
//! requests. Discovered tools are surfaced to the frontend via `list_mcp_tools`;
//! calling one uses `mcp_call_tool`.
//!
//! This is intentionally a small, dependency-free JSON-RPC client (the app builds
//! offline and avoids adding an MCP crate). Servers are spawned as needed and torn
//! down when the app exits or the instance is refreshed.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

/// One configured MCP server.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct McpConfig {
    pub name: String,
    /// Full command (with args) to launch the MCP server over stdio, e.g.
    /// `["npx", "-y", "@modelcontextprotocol/server-everything"]`.
    pub command: Vec<String>,
}

/// A tool discovered on a connected MCP server.
#[derive(Debug, Clone, serde::Serialize)]
pub struct McpToolInfo {
    pub server: String,
    pub name: String,
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_schema: Option<Value>,
}

struct McpSession {
    _child: Child,
    stdin: ChildStdin,
    reader: BufReader<ChildStdout>,
    next_id: u64,
    tools: Vec<McpToolInfo>,
}

fn parse_command(base: String) -> Vec<String> {
    // Split on whitespace, respecting simple quoting.
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_q = false;
    for c in base.chars() {
        match c {
            '"' => in_q = !in_q,
            ' ' if !in_q => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
            }
            _ => cur.push(c),
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn spawn_session(cfg: &McpConfig) -> Result<McpSession, String> {
    let parts = if cfg.command.len() >= 2 {
        cfg.command.clone()
    } else if cfg.command.len() == 1 {
        parse_command(cfg.command[0].clone())
    } else {
        return Err(format!("MCP server '{}': empty command", cfg.name));
    };
    let mut c = Command::new(&parts[0]);
    for a in &parts[1..] {
        c.arg(a);
    }
    let mut child = c
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("MCP server '{}' failed to start: {e}", cfg.name))?;
    let stdin = child.stdin.take().ok_or("MCP stdin unavailable")?;
    let stdout = child.stdout.take().ok_or("MCP stdout unavailable")?;
    Ok(McpSession {
        _child: child,
        stdin,
        reader: BufReader::new(stdout),
        next_id: 1,
        tools: Vec::new(),
    })
}

impl McpSession {
    fn request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id;
        self.next_id += 1;
        let msg = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        writeln!(
            self.stdin,
            "{}",
            serde_json::to_string(&msg).map_err(|e| format!("mcp encode: {e}"))?
        )
        .map_err(|e| format!("mcp write: {e}"))?;
        self.stdin.flush().map_err(|e| format!("mcp flush: {e}"))?;
        // Read frames until we get the matching id (or a notification is skipped).
        let mut line = String::new();
        loop {
            line.clear();
            self.reader
                .read_line(&mut line)
                .map_err(|e| format!("mcp read: {e}"))?;
            if line.trim().is_empty() {
                continue;
            }
            let v: Value =
                serde_json::from_str(&line).map_err(|e| format!("mcp parse: {e} — {line}"))?;
            if v.get("id").and_then(Value::as_u64) == Some(id) {
                if let Some(err) = v.get("error") {
                    return Err(err
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("mcp error")
                        .to_string());
                }
                return Ok(v.get("result").cloned().unwrap_or(Value::Null));
            }
        }
    }

    fn handshake(&mut self, name: &str) -> Result<(), String> {
        self.request(
            "initialize",
            json!({
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": { "name": "workspace", "version": "0.1.0" }
            }),
        )?;
        // Some servers want an `initialized` notification.
        let _ = writeln!(
            self.stdin,
            "{}",
            json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })
        );
        let _ = self.stdin.flush();
        // Fetch tools.
        let res = self.request("tools/list", json!({}))?;
        let mut tools = Vec::new();
        if let Some(arr) = res.get("tools").and_then(Value::as_array) {
            for t in arr {
                tools.push(McpToolInfo {
                    server: name.to_string(),
                    name: t.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
                    description: t.get("description").and_then(Value::as_str).map(String::from),
                    input_schema: t.get("inputSchema").cloned(),
                });
            }
        }
        self.tools = tools;
        Ok(())
    }

    fn call(&mut self, tool: &str, args: Value) -> Result<Value, String> {
        let res = self.request(
            "tools/call",
            json!({ "name": tool, "arguments": args }),
        )?;
        Ok(res)
    }
}

/// Opened MCP sessions, one per configured server, keyed by server name.
pub struct McpManager {
    sessions: HashMap<String, McpSession>,
}

impl McpManager {
    pub fn new() -> Self {
        McpManager { sessions: HashMap::new() }
    }

    /// Connect to configured servers (if not already connected). Returns the
    /// number of tools discovered across all live servers.
    pub fn refresh(&mut self, configs: &[McpConfig], log: &dyn Fn(&str)) -> (usize, Vec<String>) {
        let mut tool_count = 0usize;
        let mut errors = Vec::new();
        for cfg in configs {
            if cfg.command.is_empty() {
                continue;
            }
            if self.sessions.contains_key(&cfg.name) {
                tool_count += self.sessions[&cfg.name].tools.len();
                continue;
            }
            match spawn_session(cfg).and_then(|mut s| {
                s.handshake(&cfg.name)?;
                Ok(s)
            }) {
                Ok(session) => {
                    tool_count += session.tools.len();
                    log(&format!("MCP connected: {} ({} tools)", cfg.name, session.tools.len()));
                    self.sessions.insert(cfg.name.clone(), session);
                }
                Err(e) => {
                    errors.push(format!("{}: {e}", cfg.name));
                    log(&format!("MCP failed to connect: {e}"));
                }
            }
        }
        (tool_count, errors)
    }

    pub fn list_tools(&self) -> Vec<McpToolInfo> {
        let mut all = Vec::new();
        for s in self.sessions.values() {
            all.extend(s.tools.iter().cloned());
        }
        all
    }
}

/// Invoke a tool on the server that owns it. The tool name is `server::tool` (the
/// frontend sends the fully-qualified name we advertise).
pub fn call(mgr: &mut McpManager, server: &str, tool: &str, args: Value) -> Result<Value, String> {
    let session = mgr
        .sessions
        .get_mut(server)
        .ok_or_else(|| format!("MCP server '{server}' is not connected"))?;
    session.call(tool, args)
}

/// Load/save the MCP server config list to the app config directory so
/// configured servers persist across launches.
pub fn load_config(config_dir: Option<&std::path::Path>) -> Vec<McpConfig> {
    let Some(dir) = config_dir else { return Vec::new() };
    let file = dir.join("mcp_servers.json");
    let Ok(raw) = std::fs::read_to_string(&file) else {
        return Vec::new();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

pub fn save_config(config_dir: Option<&std::path::Path>, cfg: &[McpConfig]) {
    let Some(dir) = config_dir else { return };
    let file = dir.join("mcp_servers.json");
    if let Ok(json) = serde_json::to_string_pretty(cfg) {
        let _ = std::fs::create_dir_all(dir);
        let _ = std::fs::write(file, json);
    }
}