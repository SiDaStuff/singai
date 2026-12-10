//! Bounded MCP client. Server configuration is local to this installation.
//! Servers are trusted programs/services; no sampling, roots or elicitation
//! capabilities are advertised to them.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    io::{BufRead, BufReader, Read, Write},
    path::Path,
    process::{Child, Command, Stdio},
    sync::{mpsc, Arc, Mutex},
    time::{Duration, Instant},
};

const VERSION: &str = "2025-11-25";
const VERSIONS: &[&str] = &[VERSION, "2025-06-18", "2025-03-26", "2024-11-05"];
const LIMIT: usize = 4 * 1024 * 1024;
fn enabled() -> bool {
    true
}
fn timeout() -> u64 {
    30
}
fn transport() -> String {
    "stdio".into()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpConfig {
    pub name: String,
    #[serde(default = "transport")]
    pub transport: String,
    #[serde(default)]
    pub command: Vec<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default = "enabled")]
    pub enabled: bool,
    #[serde(default = "timeout")]
    pub timeout_secs: u64,
}
#[derive(Debug, Clone, Serialize)]
pub struct McpToolInfo {
    pub server: String,
    pub name: String,
    pub description: Option<String>,
    pub input_schema: Value,
}
#[derive(Clone, Serialize)]
pub struct ServerStatus {
    pub name: String,
    pub status: String,
    pub error: Option<String>,
    pub tools: usize,
    pub capabilities: Value,
    pub server_info: Value,
}
#[derive(Serialize)]
pub struct McpSnapshot {
    pub servers: Vec<ServerStatus>,
    pub tools: Vec<McpToolInfo>,
    pub errors: Vec<String>,
}

pub fn validate(configs: &[McpConfig]) -> Result<(), String> {
    if configs.len() > 32 {
        return Err("At most 32 MCP servers are supported".into());
    }
    let mut names = HashSet::new();
    for c in configs {
        if c.name.trim().is_empty()
            || c.name.len() > 100
            || c.name.contains("::")
            || !names.insert(&c.name)
        {
            return Err(
                "MCP names must be unique, nonempty, at most 100 characters and contain no ::"
                    .into(),
            );
        }
        if !(1..=120).contains(&c.timeout_secs) {
            return Err(format!("{}: timeout_secs must be 1–120", c.name));
        }
        match c.transport.as_str() {
            "stdio" => {
                if c.command.is_empty() || c.command[0].trim().is_empty() {
                    return Err(format!(
                        "{}: command must be an executable followed by separate arguments",
                        c.name
                    ));
                }
                if c.command.iter().any(|s| s.contains('\0'))
                    || c.env
                        .iter()
                        .any(|(k, v)| k.is_empty() || k.contains(['=', '\0']) || v.contains('\0'))
                {
                    return Err(format!("{}: invalid command or environment", c.name));
                }
                if let Some(dir) = &c.cwd {
                    if !Path::new(dir).is_absolute() || !Path::new(dir).is_dir() {
                        return Err(format!(
                            "{}: cwd must be an existing absolute directory",
                            c.name
                        ));
                    }
                }
            }
            "http" => {
                let url = reqwest::Url::parse(c.url.as_deref().unwrap_or(""))
                    .map_err(|_| format!("{}: invalid HTTP URL", c.name))?;
                if !matches!(url.scheme(), "http" | "https")
                    || !url.username().is_empty()
                    || url.password().is_some()
                    || url.fragment().is_some()
                {
                    return Err(format!(
                        "{}: use an HTTP(S) URL without credentials or fragment",
                        c.name
                    ));
                }
                for (k, v) in &c.headers {
                    let name = reqwest::header::HeaderName::from_bytes(k.as_bytes())
                        .map_err(|_| "Invalid MCP header name")?;
                    reqwest::header::HeaderValue::from_str(v)
                        .map_err(|_| "Invalid MCP header value")?;
                    if matches!(
                        name.as_str(),
                        "host"
                            | "content-length"
                            | "content-type"
                            | "accept"
                            | "mcp-session-id"
                            | "mcp-protocol-version"
                    ) {
                        return Err(format!("Reserved MCP header: {k}"));
                    }
                }
            }
            _ => return Err(format!("{}: transport must be stdio or http", c.name)),
        }
    }
    Ok(())
}

#[cfg(windows)]
struct ServerJob(std::os::windows::io::OwnedHandle);
#[cfg(windows)]
impl ServerJob {
    fn attach(child: &Child) -> Result<Self, String> {
        use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
        use windows_sys::Win32::System::JobObjects::*;
        // A private, non-inheritable job owns this server and every descendant.
        // Closing it on timeout, reconnect or exit terminates the whole tree.
        unsafe {
            let raw = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if raw.is_null() {
                return Err(std::io::Error::last_os_error().to_string());
            }
            let handle = OwnedHandle::from_raw_handle(raw);
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                raw,
                JobObjectExtendedLimitInformation,
                &limits as *const _ as *const _,
                std::mem::size_of_val(&limits) as u32,
            ) == 0
                || AssignProcessToJobObject(raw, child.as_raw_handle()) == 0
            {
                return Err(format!(
                    "Cannot contain MCP server process: {}",
                    std::io::Error::last_os_error()
                ));
            }
            Ok(Self(handle))
        }
    }
    fn terminate(&self) {
        use std::os::windows::io::AsRawHandle;
        unsafe {
            windows_sys::Win32::System::JobObjects::TerminateJobObject(self.0.as_raw_handle(), 1);
        }
    }
}

type WriteJob = (Vec<u8>, mpsc::SyncSender<Result<(), String>>);
struct StdioTransport {
    child: Child,
    #[cfg(windows)]
    job: ServerJob,
    writer: mpsc::SyncSender<WriteJob>,
    frames: mpsc::Receiver<Result<Value, String>>,
}
impl Drop for StdioTransport {
    fn drop(&mut self) {
        #[cfg(windows)]
        self.job.terminate();
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
struct HttpTransport {
    client: reqwest::blocking::Client,
    url: String,
    headers: HashMap<String, String>,
    session: Option<String>,
    version: Option<String>,
}
impl HttpTransport {
    fn post(&mut self, message: &Value) -> Result<Option<Value>, String> {
        let mut req = self
            .client
            .post(&self.url)
            .header("Accept", "application/json, text/event-stream")
            .json(message);
        for (k, v) in &self.headers {
            req = req.header(k, v);
        }
        if let Some(s) = &self.session {
            req = req.header("Mcp-Session-Id", s);
        }
        if let Some(v) = &self.version {
            req = req.header("MCP-Protocol-Version", v);
        }
        let response = req
            .send()
            .map_err(|e| format!("MCP HTTP request failed: {}", e.without_url()))?;
        if response.status() == reqwest::StatusCode::NOT_FOUND && self.session.take().is_some() {
            self.version = None;
            return Err("MCP session expired".into());
        }
        if !response.status().is_success() {
            return Err(format!("MCP HTTP status {}", response.status()));
        }
        if let Some(s) = response.headers().get("mcp-session-id") {
            self.session = Some(
                s.to_str()
                    .map_err(|_| "Invalid MCP session id")?
                    .to_string(),
            );
        }
        if message.get("id").is_none() || message.get("method").is_none() {
            return Ok(None);
        }
        let is_sse = response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|s| s.starts_with("text/event-stream"));
        if is_sse {
            read_sse_with_callbacks(response, &message["id"], |value| {
                if let Some(reply) = callback_reply(value) {
                    self.post(&reply)?;
                }
                Ok(())
            })
            .map(Some)
        } else {
            let mut bytes = Vec::new();
            response
                .take((LIMIT + 1) as u64)
                .read_to_end(&mut bytes)
                .map_err(|e| e.to_string())?;
            if bytes.len() > LIMIT {
                return Err("MCP response exceeds 4 MiB".into());
            }
            let value: Value =
                serde_json::from_slice(&bytes).map_err(|e| format!("Invalid MCP JSON: {e}"))?;
            if value["id"] != message["id"] {
                return Err("MCP response id mismatch".into());
            }
            Ok(Some(value))
        }
    }
}
impl Drop for HttpTransport {
    fn drop(&mut self) {
        if let Some(session) = &self.session {
            let mut req = self
                .client
                .delete(&self.url)
                .timeout(Duration::from_secs(2))
                .header("Mcp-Session-Id", session);
            for (k, v) in &self.headers {
                req = req.header(k, v);
            }
            if let Some(v) = &self.version {
                req = req.header("MCP-Protocol-Version", v);
            }
            let _ = req.send();
        }
    }
}
fn callback_reply(value: &Value) -> Option<Value> {
    let id = value.get("id")?;
    Some(if value["method"] == "ping" {
        json!({"jsonrpc":"2.0","id":id,"result":{}})
    } else {
        json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Client capability not supported"}})
    })
}
#[cfg(test)]
fn read_sse(reader: impl Read, id: &Value) -> Result<Value, String> {
    read_sse_with_callbacks(reader, id, |_| Err("No callback handler".into()))
}
fn read_sse_with_callbacks(
    reader: impl Read,
    id: &Value,
    mut callback: impl FnMut(&Value) -> Result<(), String>,
) -> Result<Value, String> {
    let mut reader = BufReader::new(reader.take((LIMIT + 1) as u64));
    let mut total = 0;
    let mut data = String::new();
    loop {
        let mut line = String::new();
        let n = reader
            .read_line(&mut line)
            .map_err(|e| format!("MCP SSE: {e}"))?;
        total += n;
        if total > LIMIT {
            return Err("MCP SSE response exceeds 4 MiB".into());
        }
        if n == 0 || line.trim_end().is_empty() {
            if !data.is_empty() {
                let value: Value = serde_json::from_str(data.trim_end())
                    .map_err(|e| format!("Invalid MCP SSE JSON: {e}"))?;
                if value["jsonrpc"] != "2.0" {
                    return Err("Invalid MCP JSON-RPC version".into());
                }
                if value.get("method").is_some() && value.get("id").is_some() {
                    callback(&value)?;
                } else if value.get("id") == Some(id) {
                    return Ok(value);
                }
                data.clear();
            }
            if n == 0 {
                return Err("MCP SSE closed before response".into());
            }
        } else if let Some(value) = line.strip_prefix("data:") {
            data.push_str(
                value
                    .strip_prefix(' ')
                    .unwrap_or(value)
                    .trim_end_matches(['\r', '\n']),
            );
            data.push('\n');
        }
    }
}
enum Transport {
    Stdio(StdioTransport),
    Http(HttpTransport),
}
struct McpSession {
    transport: Transport,
    next_id: u64,
    timeout: Duration,
    tools: Vec<McpToolInfo>,
    capabilities: Value,
    server_info: Value,
    /// Fingerprint of the config this session was spawned from; `refresh` uses
    /// it to keep a live (stateful) session instead of re-handshaking when the
    /// user edits an unrelated server's settings.
    config_signature: u64,
}

/// Stable fingerprint of the fields that determine how a session is spawned.
fn signature(c: &McpConfig) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    c.transport.hash(&mut hasher);
    c.command.hash(&mut hasher);
    for (k, v) in &c.env {
        k.hash(&mut hasher);
        v.hash(&mut hasher);
    }
    c.cwd.hash(&mut hasher);
    c.url.hash(&mut hasher);
    for (k, v) in &c.headers {
        k.hash(&mut hasher);
        v.hash(&mut hasher);
    }
    c.enabled.hash(&mut hasher);
    c.timeout_secs.hash(&mut hasher);
    hasher.finish()
}
impl McpSession {
    fn send(&mut self, message: &Value) -> Result<Option<Value>, String> {
        match &mut self.transport {
            Transport::Http(http) => http.post(message),
            Transport::Stdio(io) => {
                let mut bytes = serde_json::to_vec(message).map_err(|e| e.to_string())?;
                bytes.push(b'\n');
                let (tx, rx) = mpsc::sync_channel(1);
                io.writer
                    .try_send((bytes, tx))
                    .map_err(|_| "MCP writer disconnected or busy")?;
                rx.recv_timeout(self.timeout)
                    .map_err(|_| "MCP write timed out")??;
                Ok(None)
            }
        }
    }
    fn request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id;
        self.next_id += 1;
        let message = json!({"jsonrpc":"2.0","id":id,"method":method,"params":params});
        if serde_json::to_vec(&message)
            .map_err(|e| e.to_string())?
            .len()
            > LIMIT
        {
            return Err("MCP request exceeds 4 MiB".into());
        }
        let immediate = self.send(&message)?;
        let deadline = Instant::now() + self.timeout;
        let mut first = immediate;
        loop {
            if Instant::now() >= deadline {
                return Err("MCP server request timed out".into());
            }
            let value = if let Some(value) = first.take() {
                value
            } else {
                let Transport::Stdio(io) = &self.transport else {
                    return Err("Missing MCP HTTP response".into());
                };
                io.frames
                    .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                    .map_err(|_| "MCP server timed out or disconnected")??
            };
            if value["jsonrpc"] != "2.0" {
                return Err("Invalid MCP JSON-RPC version".into());
            }
            if value.get("method").is_some() {
                if let Some(callback_id) = value.get("id") {
                    let reply = if value["method"] == "ping" {
                        json!({"jsonrpc":"2.0","id":callback_id,"result":{}})
                    } else {
                        json!({"jsonrpc":"2.0","id":callback_id,"error":{"code":-32601,"message":"Client capability not supported"}})
                    };
                    self.send(&reply)?;
                }
                continue;
            }
            if value["id"] != id {
                continue;
            }
            if let Some(error) = value.get("error") {
                return Err(format!(
                    "MCP RPC error {}: {}",
                    error["code"],
                    error["message"].as_str().unwrap_or("server error")
                ));
            }
            return value
                .get("result")
                .cloned()
                .ok_or_else(|| "Missing MCP result".into());
        }
    }
    fn handshake(&mut self, name: &str) -> Result<(), String> {
        self.tools.clear();
        let init = self.request("initialize", json!({"protocolVersion":VERSION,"capabilities":{},"clientInfo":{"name":"Workspace","version":env!("CARGO_PKG_VERSION")}}))?;
        let negotiated = init["protocolVersion"]
            .as_str()
            .ok_or("Missing MCP protocol version")?;
        if !VERSIONS.contains(&negotiated) {
            return Err(format!("Unsupported MCP protocol version {negotiated}"));
        }
        if let Transport::Http(http) = &mut self.transport {
            http.version = Some(negotiated.into());
        }
        self.capabilities = init.get("capabilities").cloned().unwrap_or(json!({}));
        self.server_info = init.get("serverInfo").cloned().unwrap_or(json!({}));
        self.send(&json!({"jsonrpc":"2.0","method":"notifications/initialized"}))?;
        if self.capabilities.get("tools").is_some() {
            let mut cursor: Option<String> = None;
            let mut seen = HashSet::new();
            for _ in 0..100 {
                let params = cursor
                    .as_ref()
                    .map(|c| json!({"cursor":c}))
                    .unwrap_or(json!({}));
                let page = self.request("tools/list", params)?;
                let arr = page["tools"].as_array().ok_or("Invalid MCP tools list")?;
                for tool in arr {
                    let tool_name = tool["name"].as_str().ok_or("MCP tool missing name")?;
                    self.tools.push(McpToolInfo {
                        server: name.into(),
                        name: tool_name.into(),
                        description: tool["description"].as_str().map(str::to_string),
                        input_schema: tool
                            .get("inputSchema")
                            .cloned()
                            .unwrap_or(json!({"type":"object"})),
                    });
                }
                if self.tools.len() > 10000 {
                    return Err("MCP tool catalog too large".into());
                }
                cursor = page["nextCursor"].as_str().map(str::to_string);
                match &cursor {
                    None => return Ok(()),
                    Some(c) if !seen.insert(c.clone()) => {
                        return Err("Repeated MCP pagination cursor".into())
                    }
                    _ => {}
                }
            }
            return Err("MCP tool pagination exceeded 100 pages".into());
        }
        Ok(())
    }
}
fn spawn_session(c: &McpConfig) -> Result<McpSession, String> {
    let io = if c.transport == "http" {
        Transport::Http(HttpTransport {
            client: reqwest::blocking::Client::builder()
                .timeout(Duration::from_secs(c.timeout_secs))
                .connect_timeout(Duration::from_secs(c.timeout_secs.min(15)))
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .map_err(|e| e.to_string())?,
            url: c.url.clone().unwrap_or_default(),
            headers: c.headers.clone(),
            session: None,
            version: None,
        })
    } else {
        let mut cmd = Command::new(&c.command[0]);
        cmd.args(&c.command[1..])
            .envs(&c.env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Some(cwd) = &c.cwd {
            cmd.current_dir(cwd);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to launch {}: {e}", c.name))?;
        #[cfg(windows)]
        let job = match ServerJob::attach(&child) {
            Ok(job) => job,
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error);
            }
        };
        let mut stdin = child.stdin.take().ok_or("MCP stdin unavailable")?;
        let stdout = child.stdout.take().ok_or("MCP stdout unavailable")?;
        let (writer, writes) =
            mpsc::sync_channel::<(Vec<u8>, mpsc::SyncSender<Result<(), String>>)>(1);
        std::thread::spawn(move || {
            while let Ok((bytes, done)) = writes.recv() {
                let result = stdin
                    .write_all(&bytes)
                    .and_then(|_| stdin.flush())
                    .map_err(|e| format!("MCP write: {e}"));
                let failed = result.is_err();
                let _ = done.send(result);
                if failed {
                    break;
                }
            }
        });
        let (tx, rx) = mpsc::sync_channel(32);
        let callback_writer = writer.clone();
        let callback_timeout = Duration::from_secs(c.timeout_secs);
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            loop {
                let mut bytes = Vec::new();
                let result = match (&mut reader)
                    .take((LIMIT + 1) as u64)
                    .read_until(b'\n', &mut bytes)
                {
                    Ok(0) => Err("MCP server closed stdout".into()),
                    Ok(_) if bytes.len() > LIMIT => Err("MCP frame exceeds 4 MiB".into()),
                    Ok(_) => serde_json::from_slice::<Value>(&bytes)
                        .map_err(|e| format!("Invalid MCP frame: {e}")),
                    Err(e) => Err(format!("MCP read: {e}")),
                };
                if let Ok(value) = &result {
                    if value.get("method").is_some() {
                        if let Some(reply) = callback_reply(value) {
                            let (done, ack) = mpsc::sync_channel(1);
                            let mut bytes = serde_json::to_vec(&reply).unwrap();
                            bytes.push(b'\n');
                            if callback_writer.try_send((bytes, done)).is_err()
                                || !matches!(ack.recv_timeout(callback_timeout), Ok(Ok(())))
                            {
                                let _ = tx.send(Err("MCP callback response failed".into()));
                                break;
                            }
                        }
                        // Notifications need no response and must not fill the result queue.
                        continue;
                    }
                }
                let failed = result.is_err();
                if tx.send(result).is_err() || failed {
                    break;
                }
            }
        });
        Transport::Stdio(StdioTransport {
            child,
            #[cfg(windows)]
            job,
            writer,
            frames: rx,
        })
    };
    let mut session = McpSession {
        transport: io,
        next_id: 1,
        timeout: Duration::from_secs(c.timeout_secs),
        tools: vec![],
        capabilities: json!({}),
        server_info: json!({}),
        config_signature: signature(c),
    };
    session.handshake(&c.name)?;
    Ok(session)
}

pub struct McpManager {
    /// One session per enabled server. Each session owns its own RPC lock, so a
    /// slow tool call on one server (e.g. a 60s Blender viewport render) never
    /// blocks requests to a different server.
    sessions: HashMap<String, Arc<McpServer>>,
    statuses: Vec<ServerStatus>,
    /// The most recently applied configuration, kept so a dropped session can
    /// transparently respawn on the next request (see `begin_request`).
    configs: Option<Vec<McpConfig>>,
}

/// A connected server session paired with a per-server request lock. The lock
/// serializes calls WITHIN one server (JSON-RPC over a single transport must
/// not interleave), while separate servers proceed fully in parallel.
pub struct McpServer {
    lock: Mutex<McpSession>,
}
impl McpServer {
    /// Run one RPC on this server, serializing on the server's own lock. On an
    /// expired session the handshake is retried, but the original request is
    /// NEVER replayed automatically (it may be state-changing).
    pub fn request(&self, server: &str, method: &str, params: Value) -> Result<Value, String> {
        let mut session = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let result = session.request(method, params);
        if result.as_ref().is_err_and(|e| e == "MCP session expired") {
            session.handshake(server)?;
            // Session renewed; the caller must re-approve and retry.
            return Err(
                "MCP session renewed; the original request was not replayed. Retry with approval."
                    .into(),
            );
        }
        result
    }
}

impl McpManager {
    pub fn new() -> Self {
        Self {
            sessions: HashMap::new(),
            statuses: vec![],
            configs: None,
        }
    }
    pub fn refresh(&mut self, configs: &[McpConfig]) -> McpSnapshot {
        self.configs = Some(configs.to_vec());
        // Drop sessions for servers that were removed, and remember the ones
        // whose (enabled) config is UNCHANGED so an unrelated edit does not
        // kill a stateful editor bridge (Unity project attach, Blender link).
        let previous = std::mem::take(&mut self.sessions);
        self.statuses.clear();
        let mut next: HashMap<String, Arc<McpServer>> = HashMap::new();
        for c in configs {
            let reusable = previous
                .get(&c.name)
                .filter(|s| {
                    let session = s.lock.lock().unwrap_or_else(|e| e.into_inner());
                    session.config_signature == signature(c)
                })
                .is_some();
            let mut state = ServerStatus {
                name: c.name.clone(),
                status: if c.enabled {
                    "disconnected"
                } else {
                    "disabled"
                }
                .into(),
                error: None,
                tools: 0,
                capabilities: json!({}),
                server_info: json!({}),
            };
            if c.enabled {
                if let Some(s) = previous.get(&c.name).filter(|_| reusable) {
                    // Reuse the live session and its status; do not re-handshake.
                    let session = s.lock.lock().unwrap_or_else(|e| e.into_inner());
                    state.status = "connected".into();
                    state.tools = session.tools.len();
                    state.capabilities = session.capabilities.clone();
                    state.server_info = session.server_info.clone();
                    next.insert(c.name.clone(), Arc::clone(s));
                    self.statuses.push(state);
                    continue;
                }
                match spawn_session(c) {
                    Ok(s) => {
                        state.status = "connected".into();
                        state.tools = s.tools.len();
                        state.capabilities = s.capabilities.clone();
                        state.server_info = s.server_info.clone();
                        next.insert(
                            c.name.clone(),
                            Arc::new(McpServer {
                                lock: Mutex::new(s),
                            }),
                        );
                    }
                    Err(e) => {
                        state.status = "error".into();
                        state.error = Some(e);
                    }
                }
            }
            self.statuses.push(state);
        }
        self.sessions = next;
        self.snapshot()
    }
    pub fn list_tools(&self) -> Vec<McpToolInfo> {
        let mut all: Vec<_> = self
            .sessions
            .values()
            .flat_map(|s| {
                s.lock
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .tools
                    .clone()
            })
            .collect();
        all.sort_by(|a, b| (&a.server, &a.name).cmp(&(&b.server, &b.name)));
        all
    }
    pub fn snapshot(&self) -> McpSnapshot {
        McpSnapshot {
            servers: self.statuses.clone(),
            tools: self.list_tools(),
            errors: self
                .statuses
                .iter()
                .filter_map(|s| s.error.as_ref().map(|e| format!("{}: {e}", s.name)))
                .collect(),
        }
    }
    /// Validate a request and grab the target server's session handle WITHOUT
    /// holding the manager lock for the RPC itself: callers run
    /// [`McpServer::request`] on the returned Arc, so a slow call on one server
    /// never blocks access to another server (or to status/config commands).
    /// Takes `&mut self` only to transparently respawn a dropped session.
    pub fn begin_request(
        &mut self,
        server: &str,
        method: &str,
        params: &Value,
    ) -> Result<Arc<McpServer>, String> {
        if !matches!(
            method,
            "tools/list"
                | "tools/call"
                | "resources/list"
                | "resources/templates/list"
                | "resources/read"
                | "prompts/list"
                | "prompts/get"
                | "completion/complete"
                | "logging/setLevel"
                | "ping"
        ) {
            return Err("Unsupported MCP method".into());
        }
        if !params.is_object() {
            return Err("MCP params must be an object".into());
        }
        if let Some(existing) = self.sessions.get(server) {
            return Ok(Arc::clone(existing));
        }
        // Transparent reconnect: a session dropped by an earlier transport
        // failure (stall, process death, frame overflow) respawns here on the
        // next request, so the model never has to "discover" first just to
        // revive it. Requires the server to still be in the CURRENT config and
        // enabled — a removed/disabled server stays not-connected.
        let st_config = self
            .configs
            .as_ref()
            .and_then(|configs| configs.iter().find(|c| &c.name == server))
            .filter(|c| c.enabled)
            .ok_or_else(|| format!("MCP server '{server}' is not connected"))?;
        match spawn_session(st_config) {
            Ok(session) => {
                let server_arc = Arc::new(McpServer {
                    lock: Mutex::new(session),
                });
                self.sessions
                    .insert(server.to_string(), Arc::clone(&server_arc));
                if let Some(status) = self.statuses.iter_mut().find(|s| s.name == server) {
                    let session = server_arc.lock.lock().unwrap_or_else(|e| e.into_inner());
                    status.status = "connected".into();
                    status.error = None;
                    status.tools = session.tools.len();
                    status.capabilities = session.capabilities.clone();
                    status.server_info = session.server_info.clone();
                }
                Ok(server_arc)
            }
            Err(error) => {
                if let Some(status) = self.statuses.iter_mut().find(|s| s.name == server) {
                    status.status = "error".into();
                    status.error = Some(error.clone());
                    status.tools = 0;
                }
                Err(format!(
                    "MCP server '{server}' could not be reconnected: {error}"
                ))
            }
        }
    }

    /// Reconcile statuses/sessions with the outcome of an RPC performed through
    /// [`begin_request`]. Transport failures drop the session; protocol errors
    /// are recoverable and keep it.
    pub fn finish_request(&mut self, server: &str, result: &Result<Value, String>) {
        let recoverable = |e: &str| {
            e.starts_with("MCP RPC error") || e.contains("the original request was not replayed")
        };
        if result.as_ref().is_err_and(|e| !recoverable(e)) {
            self.sessions.remove(server);
            if let Some(status) = self.statuses.iter_mut().find(|s| s.name == server) {
                status.status = "error".into();
                status.error = result.as_ref().err().cloned();
                status.tools = 0;
            }
        }
    }
    /// One-shot form of begin + RPC + finish, for callers that hold no other
    /// locks and don't mind serializing on the manager lock.
    pub fn request(&mut self, server: &str, method: &str, params: Value) -> Result<Value, String> {
        let s = self.begin_request(server, method, &params)?;
        let result = s.request(server, method, params);
        self.finish_request(server, &result);
        result
    }
}
pub fn load_config(config_dir: Option<&Path>) -> Result<Vec<McpConfig>, String> {
    let Some(dir) = config_dir else {
        return Ok(vec![]);
    };
    let file = dir.join("mcp_servers.json");
    let raw = match std::fs::read_to_string(file) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(format!("Cannot read MCP configuration: {e}")),
    };
    let configs = serde_json::from_str::<Vec<McpConfig>>(&raw)
        .map_err(|e| format!("Invalid MCP configuration: {e}"))?;
    validate(&configs)?;
    Ok(configs)
}
pub fn save_config(config_dir: Option<&Path>, configs: &[McpConfig]) -> Result<(), String> {
    validate(configs)?;
    let dir = config_dir.ok_or("App configuration directory unavailable")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let tmp = dir.join("mcp_servers.json.tmp");
    std::fs::write(
        &tmp,
        serde_json::to_vec_pretty(configs).map_err(|e| e.to_string())?,
    )
    .map_err(|e| format!("Cannot save MCP configuration: {e}"))?;
    std::fs::rename(tmp, dir.join("mcp_servers.json"))
        .map_err(|e| format!("Cannot replace MCP configuration: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn legacy_config_and_validation() {
        let mut configs: Vec<McpConfig> =
            serde_json::from_value(json!([{"name":"test","command":["server","--flag"]}])).unwrap();
        validate(&configs).unwrap();
        assert!(configs[0].enabled);
        assert_eq!(configs[0].timeout_secs, 30);
        configs.push(configs[0].clone());
        assert!(validate(&configs).is_err());
        configs.pop();
        configs[0].timeout_secs = 0;
        assert!(validate(&configs).is_err());
    }
    #[test]
    fn sse_comments_notifications_and_multiline() {
        let input = b": heartbeat\n\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/message\"}\n\nevent: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":7,\ndata: \"result\":{\"ok\":true}}\n\n";
        assert_eq!(
            read_sse(&input[..], &json!(7)).unwrap()["result"]["ok"],
            true
        );
        assert!(read_sse(&b"data: {}\n\n"[..], &json!(7)).is_err());
    }
    #[test]
    fn blocked_methods_and_disconnected_calls() {
        let mut manager = McpManager::new();
        assert!(manager
            .request("x", "initialize", json!({}))
            .unwrap_err()
            .contains("Unsupported"));
        assert!(manager
            .request("x", "tools/call", json!({}))
            .unwrap_err()
            .contains("not connected"));
    }
    #[test]
    fn http_handshake_pagination_sessions_and_operations() {
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/mcp", listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let worker = std::thread::spawn(move || {
            for step in 0..8 {
                let deadline = Instant::now() + Duration::from_secs(10);
                let (mut stream, _) = loop {
                    match listener.accept() {
                        Ok(pair) => break pair,
                        Err(e)
                            if e.kind() == std::io::ErrorKind::WouldBlock
                                && Instant::now() < deadline =>
                        {
                            std::thread::sleep(Duration::from_millis(5))
                        }
                        Err(e) => panic!("HTTP fixture accept: {e}"),
                    }
                };
                stream.set_nonblocking(false).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut headers = String::new();
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if line == "\r\n" {
                        break;
                    }
                    assert!(!line.is_empty());
                    headers.push_str(&line);
                }
                let lower = headers.to_lowercase();
                assert!(lower.contains("authorization: bearer fixture"));
                if step > 0 {
                    assert!(lower.contains("mcp-session-id: fixture-session"));
                    assert!(lower.contains("mcp-protocol-version: 2025-03-26"));
                }
                if step == 7 {
                    assert!(headers.starts_with("DELETE "));
                    write!(
                        stream,
                        "HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n"
                    )
                    .unwrap();
                    continue;
                }
                let size: usize = lower
                    .lines()
                    .find_map(|l| {
                        l.strip_prefix("content-length:")
                            .map(|s| s.trim().parse().unwrap())
                    })
                    .unwrap();
                let mut body = vec![0; size];
                reader.read_exact(&mut body).unwrap();
                let message: Value = serde_json::from_slice(&body).unwrap();
                let result = match step {
                    0 => {
                        assert_eq!(message["method"], "initialize");
                        json!({"protocolVersion":"2025-03-26","capabilities":{"tools":{},"resources":{},"prompts":{}},"serverInfo":{"name":"fixture","version":"1"}})
                    }
                    1 => {
                        assert_eq!(message["method"], "notifications/initialized");
                        write!(stream,"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
                        continue;
                    }
                    2 => {
                        json!({"tools":[{"name":"one","inputSchema":{"type":"object"}}],"nextCursor":"page2"})
                    }
                    3 => {
                        assert_eq!(message["params"]["cursor"], "page2");
                        json!({"tools":[{"name":"two","inputSchema":{"type":"object"}}]})
                    }
                    4 => {
                        assert_eq!(message["method"], "tools/call");
                        json!({"content":[{"type":"text","text":"hello"}],"structuredContent":{"ok":true}})
                    }
                    5 => {
                        assert_eq!(message["method"], "resources/read");
                        json!({"contents":[{"uri":"test://resource","text":"resource"}]})
                    }
                    6 => {
                        assert_eq!(message["method"], "prompts/get");
                        json!({"messages":[{"role":"user","content":{"type":"text","text":"prompt"}}]})
                    }
                    _ => unreachable!(),
                };
                let response = json!({"jsonrpc":"2.0","id":message["id"],"result":result});
                let (kind, body) = if step == 4 {
                    ("text/event-stream", format!("data: {response}\n\n"))
                } else {
                    ("application/json", response.to_string())
                };
                write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: {kind}\r\nMcp-Session-Id: fixture-session\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).unwrap();
            }
        });
        let config: McpConfig=serde_json::from_value(json!({"name":"fixture","transport":"http","url":url,"headers":{"Authorization":"Bearer fixture"},"timeout_secs":3})).unwrap();
        let mut manager = McpManager::new();
        let snapshot = manager.refresh(&[config]);
        assert!(snapshot.errors.is_empty(), "{:?}", snapshot.errors);
        assert_eq!(snapshot.tools.len(), 2);
        assert_eq!(
            manager
                .request(
                    "fixture",
                    "tools/call",
                    json!({"name":"one","arguments":{}})
                )
                .unwrap()["structuredContent"]["ok"],
            true
        );
        assert_eq!(
            manager
                .request(
                    "fixture",
                    "resources/read",
                    json!({"uri":"test://resource"})
                )
                .unwrap()["contents"][0]["text"],
            "resource"
        );
        assert_eq!(
            manager
                .request("fixture", "prompts/get", json!({"name":"example"}))
                .unwrap()["messages"][0]["content"]["text"],
            "prompt"
        );
        drop(manager);
        worker.join().unwrap();
    }
    #[test]
    fn stdio_handshake_tool_error_exit_and_timeout() {
        let script = r#"const r=require('readline').createInterface({input:process.stdin});r.on('line',l=>{const m=JSON.parse(l);if(!m.id)return;let result={};if(m.method==='initialize')result={protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};if(m.method==='tools/list')result={tools:[{name:'echo',inputSchema:{type:'object'}}]};if(m.method==='tools/call'){if(m.params.name==='exit')process.exit(0);if(m.params.name==='hang')return;result={isError:true,content:[{type:'text',text:'expected error'}]};}console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));});"#;
        let config: McpConfig = serde_json::from_value(
            json!({"name":"fixture","command":["node","-e",script],"timeout_secs":1}),
        )
        .unwrap();
        let mut manager = McpManager::new();
        assert_eq!(
            manager.refresh(std::slice::from_ref(&config)).tools.len(),
            1
        );
        assert_eq!(
            manager
                .request("fixture", "tools/call", json!({"name":"echo"}))
                .unwrap()["isError"],
            true
        );
        let start = Instant::now();
        assert!(manager
            .request("fixture", "tools/call", json!({"name":"exit"}))
            .is_err());
        assert!(start.elapsed() < Duration::from_secs(3));
        assert_eq!(manager.snapshot().servers[0].status, "error");
        assert_eq!(manager.refresh(&[config]).tools.len(), 1);
        let start = Instant::now();
        assert!(manager
            .request("fixture", "tools/call", json!({"name":"hang"}))
            .is_err());
        assert!(start.elapsed() < Duration::from_secs(3));
        assert!(manager.sessions.is_empty());
    }
    /// Editing one server's config must not kill a live session for an
    /// UNCHANGED server (stateful editor bridges like Unity/Blender lose their
    /// attached project on a re-handshake).
    #[test]
    fn refresh_reuses_unchanged_sessions_and_respawns_changed_ones() {
        let script = r#"const r=require('readline').createInterface({input:process.stdin});r.on('line',l=>{const m=JSON.parse(l);if(!m.id)return;let result=m.method==='initialize'?{protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:{tools:[{name:'echo',inputSchema:{type:'object'}}]};console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));});"#;
        let config: McpConfig = serde_json::from_value(
            json!({"name":"fixture","command":["node","-e",script],"timeout_secs":5}),
        )
        .unwrap();
        let mut manager = McpManager::new();
        manager.refresh(std::slice::from_ref(&config));
        assert_eq!(manager.snapshot().servers[0].status, "connected");
        // Unchanged config → session reused, still connected, no re-handshake.
        manager.refresh(std::slice::from_ref(&config));
        assert_eq!(manager.snapshot().servers[0].status, "connected");
        assert_eq!(manager.snapshot().servers[0].tools, 1);
        // Same name but a changed command → the old session is dropped and the
        // server respawns (the fixture would fail handshake with a bad command).
        let mut changed = config.clone();
        changed.timeout_secs = 4;
        manager.refresh(std::slice::from_ref(&changed));
        assert_eq!(manager.snapshot().servers[0].status, "connected");
        // Disabled server → session dropped, status becomes "disabled".
        let mut disabled = changed.clone();
        disabled.enabled = false;
        manager.refresh(std::slice::from_ref(&disabled));
        assert_eq!(manager.snapshot().servers[0].status, "disabled");
    }

    /// Two servers must respond INDEPENDENTLY: while one handles a deliberately
    /// slow call, a request to the other completes without waiting for it.
    #[test]
    fn slow_call_on_one_server_does_not_block_another() {
        let fast_script = r#"const r=require('readline').createInterface({input:process.stdin});r.on('line',l=>{const m=JSON.parse(l);if(!m.id)return;let result=m.method==='initialize'?{protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'f',version:'1'}}:{tools:[{name:'echo',inputSchema:{type:'object'}}]};console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));});"#;
        let slow_script = r#"const r=require('readline').createInterface({input:process.stdin});r.on('line',l=>{const m=JSON.parse(l);if(!m.id)return;let result=m.method==='initialize'?{protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'f',version:'1'}}:{tools:[{name:'work',inputSchema:{type:'object'}}]};if(m.method==='tools/call'&&m.params.name==='work'){setTimeout(()=>console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{done:true}})),1500);return;}console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));});"#;
        let configs: Vec<McpConfig> = serde_json::from_value(json!([
            {"name":"fast","command":["node","-e",fast_script],"timeout_secs":5},
            {"name":"slow","command":["node","-e",slow_script],"timeout_secs":5},
        ]))
        .unwrap();
        let mut manager = McpManager::new();
        manager.refresh(&configs);
        // Begin the slow call on a CLONED Arc so it holds only the slow server's
        // per-session lock (exactly what commands.rs does now).
        let slow_session = manager
            .begin_request("slow", "tools/call", &json!({"name":"work"}))
            .unwrap();
        let handle = std::thread::spawn(move || {
            slow_session.request("slow", "tools/call", json!({"name":"work"}))
        });
        // Give the slow call time to acquire its lock and start waiting.
        std::thread::sleep(Duration::from_millis(300));
        // The fast server must answer while the slow call is still in flight.
        let started = Instant::now();
        assert_eq!(
            manager
                .request("fast", "tools/call", json!({"name":"echo"}))
                .unwrap()["isError"]
                .as_bool()
                .unwrap_or(false),
            false
        );
        assert!(
            started.elapsed() < Duration::from_millis(1500),
            "fast server answered in {:?}; it was blocked by the slow server",
            started.elapsed()
        );
        assert_eq!(handle.join().unwrap().unwrap()["done"], true);
    }

    #[test]
    fn configuration_replacement_and_load_errors() {
        let dir = std::env::temp_dir().join(format!(
            "workspace-mcp-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let config: McpConfig =
            serde_json::from_value(json!({"name":"test","command":["server"]})).unwrap();
        save_config(Some(&dir), &[config]).unwrap();
        assert_eq!(load_config(Some(&dir)).unwrap().len(), 1);
        save_config(Some(&dir), &[]).unwrap();
        assert!(load_config(Some(&dir)).unwrap().is_empty());
        std::fs::write(dir.join("mcp_servers.json"), "bad json").unwrap();
        assert!(load_config(Some(&dir)).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }
    /// A session dropped by a transport failure must transparently respawn on
    /// the next request — the caller never sees "not connected" for a server
    /// that is still in the enabled config.
    #[test]
    fn dropped_session_reconnects_on_next_request() {
        let script = r#"const r=require('readline').createInterface({input:process.stdin});r.on('line',l=>{const m=JSON.parse(l);if(!m.id)return;let result=m.method==='initialize'?{protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'f',version:'1'}}:{tools:[{name:'echo',inputSchema:{type:'object'}}]};if(m.method==='tools/call'&&m.params.name==='crash'){process.exit(1);}console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));});"#;
        let config: McpConfig = serde_json::from_value(
            json!({"name":"fixture","command":["node","-e",script],"timeout_secs":5}),
        )
        .unwrap();
        let mut manager = McpManager::new();
        manager.refresh(std::slice::from_ref(&config));
        assert_eq!(manager.snapshot().servers[0].status, "connected");
        // The crash kills the server process; the session is dropped.
        assert!(manager
            .request("fixture", "tools/call", json!({"name":"crash"}))
            .is_err());
        assert!(manager.sessions.is_empty());
        // The NEXT request respawns the session from the stored config and succeeds.
        assert_eq!(
            manager
                .request("fixture", "tools/call", json!({"name":"echo"}))
                .unwrap()["isError"]
                .as_bool()
                .unwrap_or(false),
            false
        );
        assert_eq!(manager.snapshot().servers[0].status, "connected");
        // A removed config stays not-connected (no respawn).
        let mut disabled = config.clone();
        disabled.enabled = false;
        manager.refresh(std::slice::from_ref(&disabled));
        assert!(manager
            .request("fixture", "tools/call", json!({"name":"echo"}))
            .is_err());
    }

    #[test]
    fn http_session_expiry_renews_without_replay_and_answers_sse_ping() {
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/mcp", listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let worker = std::thread::spawn(move || {
            let mut pending = None;
            for step in 0..8 {
                let deadline = Instant::now() + Duration::from_secs(8);
                let (mut stream, _) = loop {
                    match listener.accept() {
                        Ok(pair) => break pair,
                        Err(e)
                            if e.kind() == std::io::ErrorKind::WouldBlock
                                && Instant::now() < deadline =>
                        {
                            std::thread::sleep(Duration::from_millis(5))
                        }
                        Err(e) => panic!("HTTP fixture accept: {e}"),
                    }
                };
                stream.set_nonblocking(false).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                stream
                    .set_write_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut headers = String::new();
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if line == "\r\n" {
                        break;
                    }
                    assert!(!line.is_empty());
                    headers.push_str(&line);
                }
                let lower = headers.to_lowercase();
                if step == 7 {
                    assert!(headers.starts_with("DELETE "));
                    write!(
                        stream,
                        "HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n"
                    )
                    .unwrap();
                    continue;
                }
                let size = lower
                    .lines()
                    .find_map(|l| {
                        l.strip_prefix("content-length:")
                            .map(|s| s.trim().parse::<usize>().unwrap())
                    })
                    .unwrap();
                let mut body = vec![0; size];
                reader.read_exact(&mut body).unwrap();
                let message: Value = serde_json::from_slice(&body).unwrap();
                match step {
                    0 | 3 => {
                        assert_eq!(message["method"], "initialize");
                        assert!(!lower.contains("mcp-session-id:"));
                        let session = if step == 0 { "old" } else { "new" };
                        let body = json!({"jsonrpc":"2.0","id":message["id"],"result":{"protocolVersion":VERSION,"capabilities":{},"serverInfo":{"name":"fixture","version":"1"}}}).to_string();
                        write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: {session}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
                    }
                    1 | 4 => {
                        assert_eq!(message["method"], "notifications/initialized");
                        write!(stream, "HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
                    }
                    2 => {
                        assert_eq!(message["method"], "tools/call");
                        assert!(lower.contains("mcp-session-id: old"));
                        write!(stream, "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
                    }
                    5 => {
                        assert_eq!(
                            message["method"], "ping",
                            "Original tool call must never be replayed"
                        );
                        assert!(lower.contains("mcp-session-id: new"));
                        let callback = json!({"jsonrpc":"2.0","id":message["id"],"method":"ping"});
                        write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {callback}\n\n").unwrap();
                        stream.flush().unwrap();
                        pending = Some((stream, message["id"].clone()));
                    }
                    6 => {
                        assert!(message.get("method").is_none());
                        assert!(message.get("result").is_some());
                        write!(stream, "HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
                        let (mut original, id) = pending.take().unwrap();
                        let result = json!({"jsonrpc":"2.0","id":id,"result":{"alive":true}});
                        write!(original, "data: {result}\n\n").unwrap();
                    }
                    _ => unreachable!(),
                }
            }
        });
        let config = serde_json::from_value(
            json!({"name":"fixture","transport":"http","url":url,"timeout_secs":3}),
        )
        .unwrap();
        let mut manager = McpManager::new();
        assert!(manager.refresh(&[config]).errors.is_empty());
        assert!(manager
            .request("fixture", "tools/call", json!({"name":"effect"}))
            .unwrap_err()
            .contains("not replayed"));
        assert_eq!(manager.snapshot().servers[0].status, "connected");
        assert_eq!(
            manager.request("fixture", "ping", json!({})).unwrap()["alive"],
            true
        );
        drop(manager);
        worker.join().unwrap();
    }
    #[test]
    fn idle_stdio_ping_is_answered() {
        let script = r#"const r=require('readline').createInterface({input:process.stdin});let pong=false;r.on('line',l=>{const m=JSON.parse(l);if(m.id==='heartbeat'){pong=m.result!=null;return;}if(!m.id){if(m.method==='notifications/initialized')console.log(JSON.stringify({jsonrpc:'2.0',id:'heartbeat',method:'ping'}));return;}let result=m.method==='initialize'?{protocolVersion:'2025-11-25',capabilities:{},serverInfo:{name:'fixture',version:'1'}}:{pong};console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));});"#;
        let config: McpConfig = serde_json::from_value(
            json!({"name":"fixture","command":["node","-e",script],"timeout_secs":2}),
        )
        .unwrap();
        let mut session = spawn_session(&config).unwrap();
        std::thread::sleep(Duration::from_millis(200));
        assert_eq!(session.request("ping", json!({})).unwrap()["pong"], true);
    }
    #[test]
    fn sse_callbacks_are_answered_even_with_matching_request_ids() {
        let input = b"data: {\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"ping\"}\n\ndata: {\"jsonrpc\":\"2.0\",\"id\":8,\"method\":\"sampling/createMessage\"}\n\ndata: {\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{}}\n\n";
        let mut replies = vec![];
        read_sse_with_callbacks(&input[..], &json!(7), |value| {
            replies.push(callback_reply(value).unwrap());
            Ok(())
        })
        .unwrap();
        assert_eq!(replies.len(), 2);
        assert!(replies[0].get("result").is_some());
        assert_eq!(replies[1]["error"]["code"], -32601);
    }
    #[cfg(windows)]
    #[test]
    fn windows_job_terminates_server_descendants() {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::{
            OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
        };
        let script = r#"const child=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});const r=require('readline').createInterface({input:process.stdin});r.on('line',l=>{const m=JSON.parse(l);if(!m.id)return;const result=m.method==='initialize'?{protocolVersion:'2025-11-25',capabilities:{},serverInfo:{name:'fixture',version:'1'}}:{pid:child.pid};console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));});"#;
        let config: McpConfig = serde_json::from_value(
            json!({"name":"fixture","command":["node","-e",script],"timeout_secs":2}),
        )
        .unwrap();
        let mut session = spawn_session(&config).unwrap();
        let pid = session.request("ping", json!({})).unwrap()["pid"]
            .as_u64()
            .unwrap() as u32;
        unsafe {
            let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
            assert!(!handle.is_null());
            drop(session);
            let status = WaitForSingleObject(handle, 2000);
            CloseHandle(handle);
            assert_eq!(status, 0, "Descendant still running after session shutdown");
        }
    }
    #[test]
    fn http_validation() {
        let config = |url: &str, headers: Value| {
            serde_json::from_value::<Vec<McpConfig>>(
                json!([{"name":"remote","transport":"http","url":url,"headers":headers}]),
            )
            .unwrap()
        };
        assert!(validate(&config(
            "https://example.com/mcp",
            json!({"Authorization":"Bearer test"})
        ))
        .is_ok());
        assert!(validate(&config("file:///secret", json!({}))).is_err());
        assert!(validate(&config("https://user:pass@example.com", json!({}))).is_err());
        assert!(validate(&config(
            "https://example.com",
            json!({"Mcp-Session-Id":"bad"})
        ))
        .is_err());
    }
}
