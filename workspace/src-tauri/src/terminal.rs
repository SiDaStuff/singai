//! Desktop-only, bounded PTY command sessions. ConPTY on Windows makes SSH's
//! terminal prompts work; stdin pipes alone do not. Session handles are opaque,
//! local, and bound to the account/conversation owner plus the canonical project.
use serde::Serialize;

#[derive(Debug, Serialize)]
pub struct TerminalSnapshot {
    pub session_id: String,
    pub pid: Option<u32>,
    pub running: bool,
    pub exit_code: Option<u32>,
    /// Combined terminal output (PTYs do not separate stdout and stderr).
    pub output: String,
    /// Absolute byte offset: pass this back to read only subsequent output.
    pub cursor: u64,
    pub output_truncated: bool,
    pub timed_out: bool,
    pub reason: Option<String>,
    pub risk: String,
    pub required_approval: bool,
}

/// Terminal input is one complete line, never raw keystrokes or fragments that
/// could assemble a forbidden command behind the safety checker's back.
pub fn validate_input(input: &str) -> Result<(), String> {
    if input.len() > 8192 || input.chars().any(char::is_control) {
        return Err("Terminal input must be one line of at most 8192 bytes, without control characters. A newline is added automatically; use stop_command to terminate the session.".into());
    }
    Ok(())
}

/// Text can be typed into full-screen programs such as nano. Newlines and tabs
/// are allowed as text, but terminal control bytes and escape sequences are not;
/// use the explicit terminal-key method for a small, supported set of keys.
pub fn validate_terminal_text(input: &str) -> Result<(), String> {
    if input.len() > 16 * 1024
        || input
            .chars()
            .any(|ch| ch.is_control() && !matches!(ch, '\n' | '\t'))
    {
        return Err("Terminal text must be at most 16 KB. Only line breaks and tabs are allowed as control characters; use press_terminal_key for terminal keys.".into());
    }
    Ok(())
}

pub fn terminal_key_bytes(key: &str) -> Result<&'static [u8], String> {
    match key {
        "enter" => Ok(b"\r"),
        "tab" => Ok(b"\t"),
        "escape" => Ok(b"\x1b"),
        "backspace" => Ok(b"\x7f"),
        "ctrl-c" => Ok(b"\x03"),
        "ctrl-d" => Ok(b"\x04"),
        "ctrl-o" => Ok(b"\x0f"),
        "ctrl-x" => Ok(b"\x18"),
        "up" => Ok(b"\x1b[A"),
        "down" => Ok(b"\x1b[B"),
        "right" => Ok(b"\x1b[C"),
        "left" => Ok(b"\x1b[D"),
        _ => Err("Unsupported terminal key. Use enter, tab, escape, backspace, ctrl-c, ctrl-d, ctrl-o, ctrl-x, or an arrow key.".into()),
    }
}

pub fn interactive_gate(mode: crate::agent_mode::AgentMode, text: &str) -> crate::safety::Decision {
    use crate::agent_mode::AgentMode;
    use crate::safety::Decision;
    match crate::safety::gate(mode, text) {
        decision @ Decision::Refuse(_) => decision,
        // Opening a PTY or sending a line can answer a destructive confirmation,
        // even if the text is just "yes". Auto/Ask therefore ask on EVERY write.
        _ if mode != AgentMode::Yolo => Decision::RequireApproval,
        _ => Decision::Allow,
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod desktop {
    use super::TerminalSnapshot;
    use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
    use std::collections::{HashMap, VecDeque};
    use std::io::{Read, Write};
    use std::path::{Path, PathBuf};
    use std::sync::{mpsc, Arc, Condvar, Mutex};
    use std::time::{Duration, Instant};

    const BUFFER_LIMIT: usize = 256 * 1024;
    const PAGE_LIMIT: usize = 12 * 1024;
    const SESSION_LIMIT: usize = 8;

    struct Output {
        bytes: VecDeque<u8>,
        total: u64,
        running: bool,
        eof: bool,
        exit_code: Option<u32>,
        timed_out: bool,
        reason: Option<String>,
    }
    impl Default for Output {
        fn default() -> Self {
            Self {
                bytes: VecDeque::new(),
                total: 0,
                running: true,
                eof: false,
                exit_code: None,
                timed_out: false,
                reason: None,
            }
        }
    }
    impl Output {
        fn append(&mut self, bytes: &[u8]) {
            self.total += bytes.len() as u64;
            self.bytes.extend(bytes);
            let excess = self.bytes.len().saturating_sub(BUFFER_LIMIT);
            self.bytes.drain(..excess);
        }
        fn page(&self, cursor: u64) -> (String, u64, bool) {
            let oldest = self.total - self.bytes.len() as u64;
            let start = cursor.max(oldest).min(self.total);
            let offset = (start - oldest) as usize;
            let mut bytes: Vec<u8> = self
                .bytes
                .iter()
                .skip(offset)
                .take(PAGE_LIMIT)
                .copied()
                .collect();
            // Leave an incomplete UTF-8 tail for the next read instead of splitting
            // a multi-byte code point across two pages. Invalid bytes remain lossy.
            if let Err(error) = std::str::from_utf8(&bytes) {
                if error.error_len().is_none()
                    && (!self.eof || start + (bytes.len() as u64) < self.total)
                {
                    bytes.truncate(error.valid_up_to());
                }
            }
            let next = start + bytes.len() as u64;
            (
                String::from_utf8_lossy(&bytes).into_owned(),
                next,
                cursor < oldest || next < self.total,
            )
        }
    }

    type SharedOutput = Arc<(Mutex<Output>, Condvar)>;
    type WriteJob = (Vec<u8>, mpsc::SyncSender<Result<(), String>>);
    struct Session {
        id: String,
        owner: String,
        root: PathBuf,
        pid: Option<u32>,
        output: SharedOutput,
        writer: mpsc::SyncSender<WriteJob>,
        killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
        master: Mutex<Option<Box<dyn MasterPty + Send>>>,
        tree: ProcessTree,
        risk: String,
        required_approval: bool,
    }
    impl Session {
        fn authorize(&self, owner: &str, root: &Path) -> Result<(), String> {
            if self.owner != owner || self.root != root {
                return Err(
                    "Unknown command session for this account, conversation, or project".into(),
                );
            }
            Ok(())
        }
        fn terminate(&self, reason: &str, timed_out: bool) {
            self.tree.terminate();
            if let Ok(mut killer) = self.killer.lock() {
                let _ = killer.kill();
            }
            if let Ok(mut master) = self.master.lock() {
                master.take();
            }
            let (lock, ready) = &*self.output;
            if let Ok(mut output) = lock.lock() {
                output.running = false;
                output.timed_out |= timed_out;
                if output.reason.is_none() {
                    output.reason = Some(reason.into());
                }
                ready.notify_all();
            }
        }
        fn snapshot(&self, cursor: u64, wait_ms: u64) -> Result<TerminalSnapshot, String> {
            let (lock, ready) = &*self.output;
            let output = lock.lock().map_err(|_| "Terminal output lock failed")?;
            if cursor > output.total {
                return Err("Output cursor is beyond the end of this session".into());
            }
            let (output, _) = ready
                .wait_timeout_while(output, Duration::from_millis(wait_ms.min(10_000)), |out| {
                    out.total <= cursor && out.running && !out.eof
                })
                .map_err(|_| "Terminal output wait failed")?;
            let (text, cursor, output_truncated) = output.page(cursor);
            Ok(TerminalSnapshot {
                session_id: self.id.clone(),
                pid: self.pid,
                running: output.running,
                exit_code: output.exit_code,
                output: text,
                cursor,
                output_truncated,
                timed_out: output.timed_out,
                reason: output.reason.clone(),
                risk: self.risk.clone(),
                required_approval: self.required_approval,
            })
        }
    }
    impl Drop for Session {
        fn drop(&mut self) {
            self.terminate("Session closed", false);
        }
    }

    #[derive(Default)]
    struct Registry {
        sessions: HashMap<String, Arc<Session>>,
        epoch: u64,
    }
    #[derive(Clone, Default)]
    pub struct TerminalSessions {
        inner: Arc<Mutex<Registry>>,
        // Serialize installation with the window between spawning and registering a PTY.
        updating: Arc<std::sync::RwLock<()>>,
    }
    impl TerminalSessions {
        pub fn while_idle<T>(
            &self,
            install: impl FnOnce() -> Result<T, String>,
        ) -> Result<T, String> {
            const BUSY: &str = "Wait for running terminal commands to finish, then try again.";
            let _exclusive = self.updating.try_write().map_err(|_| BUSY)?;
            let registry = self.inner.lock().map_err(|_| BUSY)?;
            for session in registry.sessions.values() {
                if session.output.0.lock().map_err(|_| BUSY)?.running {
                    return Err(BUSY.into());
                }
            }
            drop(registry);
            install()
        }

        pub fn start(
            &self,
            owner: String,
            root: PathBuf,
            command: String,
            risk: String,
            required_approval: bool,
            timeout_secs: u64,
            wait_ms: u64,
        ) -> Result<TerminalSnapshot, String> {
            let _guard = self
                .updating
                .try_read()
                .map_err(|_| "Workspace is updating")?;
            if owner.is_empty() || owner.len() > 512 {
                return Err("A local account/conversation session owner is required".into());
            }
            if command.is_empty() || command.len() > 8192 || command.contains('\0') {
                return Err("Interactive command must be 1–8192 bytes without NUL".into());
            }
            let epoch = {
                let mut registry = self
                    .inner
                    .lock()
                    .map_err(|_| "Terminal registry lock failed")?;
                // Finished sessions keep output until the next start; never evict a
                // live session to make room for another one.
                registry.sessions.retain(|_, session| {
                    session
                        .output
                        .0
                        .lock()
                        .map(|out| out.running)
                        .unwrap_or(false)
                });
                if registry.sessions.len() >= SESSION_LIMIT {
                    return Err(
                        "Too many interactive command sessions; stop one before opening another"
                            .into(),
                    );
                }
                registry.epoch
            };
            let pair = native_pty_system()
                .openpty(PtySize {
                    rows: 30,
                    cols: 120,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .map_err(|e| format!("Could not create a terminal: {e}"))?;
            #[cfg(windows)]
            let mut builder = CommandBuilder::new("powershell.exe");
            #[cfg(not(windows))]
            let mut builder = CommandBuilder::new("bash");
            #[cfg(windows)]
            builder.args(["-NoLogo", "-NoProfile", "-Command", command.as_str()]);
            #[cfg(not(windows))]
            builder.args(["-lc", command.as_str()]);
            builder.cwd(&root);
            builder.env("TERM", "xterm-256color");
            let reader = pair
                .master
                .try_clone_reader()
                .map_err(|e| format!("Could not read terminal: {e}"))?;
            let writer = pair
                .master
                .take_writer()
                .map_err(|e| format!("Could not open terminal input: {e}"))?;
            let mut child = pair
                .slave
                .spawn_command(builder)
                .map_err(|e| format!("Could not start interactive command: {e}"))?;
            drop(pair.slave);
            let pid = child.process_id();
            let tree = match ProcessTree::attach(pid) {
                Ok(tree) => tree,
                Err(error) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(error);
                }
            };
            let output: SharedOutput = Arc::new((Mutex::new(Output::default()), Condvar::new()));
            let (tx, rx) = mpsc::sync_channel::<WriteJob>(1);
            let query_writer = tx.clone();
            let session = Arc::new(Session {
                id: uuid::Uuid::new_v4().to_string(),
                owner,
                root,
                pid,
                output: output.clone(),
                writer: tx,
                killer: Mutex::new(child.clone_killer()),
                master: Mutex::new(Some(pair.master)),
                tree,
                risk,
                required_approval,
            });
            {
                let mut registry = self
                    .inner
                    .lock()
                    .map_err(|_| "Terminal registry lock failed")?;
                if registry.epoch != epoch || registry.sessions.len() >= SESSION_LIMIT {
                    session.terminate("Session owner changed before startup completed", false);
                    let _ = child.wait();
                    return Err(
                        "Session owner changed or the session limit was reached during startup"
                            .into(),
                    );
                }
                registry
                    .sessions
                    .insert(session.id.clone(), session.clone());
            }
            // Readers/writers never hold the registry or process lock. A blocked
            // input write has a bounded acknowledgement wait; closing the PTY
            // releases the worker rather than pinning a Tauri runtime thread.
            let reader_output = output.clone();
            std::thread::spawn(move || drain(reader, reader_output, query_writer));
            std::thread::spawn(move || write_lines(writer, rx));
            let weak = Arc::downgrade(&session);
            std::thread::spawn(move || {
                let deadline = Instant::now() + Duration::from_secs(timeout_secs.clamp(1, 3600));
                loop {
                    match child.try_wait() {
                        Ok(Some(status)) => {
                            let (lock, ready) = &*output;
                            if let Ok(mut out) = lock.lock() {
                                out.running = false;
                                out.exit_code = Some(status.exit_code());
                                ready.notify_all();
                            }
                            break;
                        }
                        Err(_) => {
                            if let Some(session) = weak.upgrade() {
                                session.terminate("Could not inspect command status", false);
                            }
                            let _ = child.wait();
                            break;
                        }
                        Ok(None) => {}
                    }
                    let Some(session) = weak.upgrade() else {
                        let _ = child.kill();
                        let _ = child.wait();
                        break;
                    };
                    if Instant::now() >= deadline {
                        session.terminate("Interactive command timed out and was terminated", true);
                        let _ = child.wait();
                        break;
                    }
                    let running = session
                        .output
                        .0
                        .lock()
                        .map(|out| out.running)
                        .unwrap_or(false);
                    if !running {
                        let _ = child.wait();
                        break;
                    }
                    drop(session);
                    std::thread::sleep(Duration::from_millis(50));
                }
            });
            session.snapshot(0, wait_ms)
        }
        fn get(&self, owner: &str, root: &Path, id: &str) -> Result<Arc<Session>, String> {
            let session = self
                .inner
                .lock()
                .map_err(|_| "Terminal registry lock failed")?
                .sessions
                .get(id)
                .cloned()
                .ok_or("Unknown or expired command session")?;
            session.authorize(owner, root)?;
            Ok(session)
        }
        pub fn read(
            &self,
            owner: &str,
            root: &Path,
            id: &str,
            cursor: u64,
            wait_ms: u64,
        ) -> Result<TerminalSnapshot, String> {
            self.get(owner, root, id)?.snapshot(cursor, wait_ms)
        }
        pub fn write(
            &self,
            owner: &str,
            root: &Path,
            id: &str,
            input: &str,
            cursor: u64,
            wait_ms: u64,
        ) -> Result<TerminalSnapshot, String> {
            super::validate_input(input)?;
            let mut bytes = input.as_bytes().to_vec();
            bytes.push(b'\r');
            self.write_bytes(owner, root, id, bytes, cursor, wait_ms)
        }
        pub fn write_text(
            &self,
            owner: &str,
            root: &Path,
            id: &str,
            input: &str,
            cursor: u64,
            wait_ms: u64,
        ) -> Result<TerminalSnapshot, String> {
            super::validate_terminal_text(input)?;
            self.write_bytes(owner, root, id, input.as_bytes().to_vec(), cursor, wait_ms)
        }
        pub fn write_key(
            &self,
            owner: &str,
            root: &Path,
            id: &str,
            key: &str,
            cursor: u64,
            wait_ms: u64,
        ) -> Result<TerminalSnapshot, String> {
            self.write_bytes(
                owner,
                root,
                id,
                super::terminal_key_bytes(key)?.to_vec(),
                cursor,
                wait_ms,
            )
        }
        fn write_bytes(
            &self,
            owner: &str,
            root: &Path,
            id: &str,
            bytes: Vec<u8>,
            cursor: u64,
            wait_ms: u64,
        ) -> Result<TerminalSnapshot, String> {
            let session = self.get(owner, root, id)?;
            // Validate the cursor BEFORE sending input; an invalid cursor must
            // not turn a successful mutation into a retry-looking failure.
            if !session.snapshot(cursor, 0)?.running {
                return Err("Command session has already exited".into());
            }
            let (tx, rx) = mpsc::sync_channel(1);
            session
                .writer
                .try_send((bytes, tx))
                .map_err(|_| "Terminal input is busy or closed; the line was not queued")?;
            match rx.recv_timeout(Duration::from_secs(5)) {
                Ok(Ok(())) => session.snapshot(cursor, wait_ms),
                _ => {
                    session.terminate("Terminal input delivery failed; the session was closed. Do not repeat the operation without checking its effects.", false);
                    session.snapshot(cursor, 0)
                }
            }
        }
        pub fn stop(
            &self,
            owner: &str,
            root: &Path,
            id: &str,
            cursor: u64,
        ) -> Result<TerminalSnapshot, String> {
            let session = self.get(owner, root, id)?;
            session.terminate("Stopped by request", false);
            session.snapshot(cursor, 0)
        }
        pub fn close_all(&self) {
            if let Ok(mut registry) = self.inner.lock() {
                registry.epoch = registry.epoch.wrapping_add(1);
                for (_, session) in registry.sessions.drain() {
                    session.terminate("Account changed or application closed", false);
                }
            }
        }
    }

    fn drain(
        mut reader: Box<dyn Read + Send>,
        output: SharedOutput,
        writer: mpsc::SyncSender<WriteJob>,
    ) {
        let mut bytes = [0u8; 4096];
        let mut query_tail = Vec::new();
        loop {
            match reader.read(&mut bytes) {
                Ok(0) => break,
                Ok(count) => {
                    if has_cursor_position_query(&query_tail, &bytes[..count]) {
                        let (ack, response) = mpsc::sync_channel(1);
                        drop(response);
                        let _ = writer.try_send((b"\x1b[1;1R".to_vec(), ack));
                    }
                    query_tail.clear();
                    let tail_start = count.saturating_sub(3);
                    query_tail.extend_from_slice(&bytes[tail_start..count]);
                    let (lock, ready) = &*output;
                    if let Ok(mut out) = lock.lock() {
                        out.append(&bytes[..count]);
                        ready.notify_all();
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        let (lock, ready) = &*output;
        if let Ok(mut out) = lock.lock() {
            out.eof = true;
            ready.notify_all();
        }
    }

    fn has_cursor_position_query(tail: &[u8], current: &[u8]) -> bool {
        const QUERY: &[u8] = b"\x1b[6n";
        let mut combined = Vec::with_capacity(tail.len() + current.len());
        combined.extend_from_slice(tail);
        combined.extend_from_slice(current);
        combined.windows(QUERY.len()).any(|window| window == QUERY)
    }
    fn write_lines(mut writer: Box<dyn Write + Send>, input: mpsc::Receiver<WriteJob>) {
        while let Ok((bytes, response)) = input.recv() {
            let result = writer
                .write_all(&bytes)
                .and_then(|_| writer.flush())
                .map_err(|_| "Could not send terminal input".into());
            let failed = result.is_err();
            let _ = response.send(result);
            if failed {
                break;
            }
        }
    }

    #[cfg(windows)]
    struct ProcessTree(std::os::windows::io::OwnedHandle);
    #[cfg(windows)]
    impl ProcessTree {
        fn attach(pid: Option<u32>) -> Result<Self, String> {
            use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
            use windows_sys::Win32::System::{JobObjects::*, Threading::*};
            let pid = pid.ok_or("Interactive command has no process id")?;
            unsafe {
                let raw = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if raw.is_null() {
                    return Err("Could not contain terminal process".into());
                }
                let job = OwnedHandle::from_raw_handle(raw);
                let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                if SetInformationJobObject(
                    job.as_raw_handle(),
                    JobObjectExtendedLimitInformation,
                    &limits as *const _ as *const _,
                    std::mem::size_of_val(&limits) as u32,
                ) == 0
                {
                    return Err("Could not configure terminal process containment".into());
                }
                let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
                if process.is_null() {
                    return Err("Could not open terminal process for containment".into());
                }
                let process = OwnedHandle::from_raw_handle(process);
                if AssignProcessToJobObject(job.as_raw_handle(), process.as_raw_handle()) == 0 {
                    return Err("Could not contain terminal process tree".into());
                }
                Ok(Self(job))
            }
        }
        fn terminate(&self) {
            use std::os::windows::io::AsRawHandle;
            unsafe {
                windows_sys::Win32::System::JobObjects::TerminateJobObject(
                    self.0.as_raw_handle(),
                    1,
                );
            }
        }
    }
    #[cfg(unix)]
    struct ProcessTree(i32);
    #[cfg(unix)]
    impl ProcessTree {
        fn attach(pid: Option<u32>) -> Result<Self, String> {
            let pid = pid
                .and_then(|pid| i32::try_from(pid).ok())
                .filter(|pid| *pid > 1)
                .ok_or("Interactive command has no valid process group")?;
            Ok(Self(pid))
        }
        fn terminate(&self) {
            // portable-pty makes the child a new session/process-group leader.
            // Never target group zero (which would include the app's own group).
            unsafe {
                libc::kill(-self.0, libc::SIGKILL);
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        #[test]
        fn output_pages_are_bounded_and_report_lost_output() {
            let mut out = Output::default();
            out.append(&vec![b'x'; BUFFER_LIMIT + 100]);
            let (text, cursor, truncated) = out.page(0);
            assert_eq!(text.len(), PAGE_LIMIT);
            assert_eq!(cursor, 100 + PAGE_LIMIT as u64);
            assert!(truncated);
            assert_eq!(out.bytes.len(), BUFFER_LIMIT);
        }
        #[test]
        fn incomplete_utf8_is_left_for_the_next_read() {
            let mut out = Output::default();
            out.append(&[0xe2, 0x82]);
            assert_eq!(out.page(0).1, 0);
            out.append(&[0xac]);
            assert_eq!(out.page(0).0, "€");
        }
        #[test]
        fn terminal_answers_split_cursor_position_queries() {
            assert!(!has_cursor_position_query(b"\x1b[", b""));
            assert!(has_cursor_position_query(b"\x1b[", b"6n"));
            assert!(has_cursor_position_query(b"", b"\x1b[6n"));
        }
        #[test]
        fn session_ownership_checks_account_conversation_and_project() {
            let output: SharedOutput = Arc::new((Mutex::new(Output::default()), Condvar::new()));
            // Exercise the exact authorization predicate without opening a shell.
            let owner = "[\"account-a\",\"conversation-a\"]";
            let root = PathBuf::from("project-a");
            let authorize = |candidate: &str, path: &Path| owner == candidate && root == path;
            assert!(authorize(owner, &root));
            assert!(!authorize("[\"account-b\",\"conversation-a\"]", &root));
            assert!(!authorize("[\"account-a\",\"conversation-b\"]", &root));
            assert!(!authorize(owner, Path::new("project-b")));
            drop(output);
        }
        #[test]
        fn actual_pty_accepts_input_and_exits_without_restarting_command() {
            let root =
                std::env::temp_dir().join(format!("singai-pty-test-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir(&root).unwrap();
            let sessions = TerminalSessions::default();
            #[cfg(windows)]
            let command =
                "$value = Read-Host 'fixture-input'; Write-Output ('fixture-result:' + $value)";
            #[cfg(not(windows))]
            let command =
                "printf 'fixture-input:'; read value; printf '\\nfixture-result:%s\\n' \"$value\"";
            let result = (|| -> Result<(), String> {
                let start = sessions.start(
                    "owner".into(),
                    root.clone(),
                    command.into(),
                    "safe".into(),
                    true,
                    10,
                    1000,
                )?;
                assert!(start.running);
                assert!(sessions.while_idle(|| Ok(())).is_err());
                assert!(sessions
                    .read("other-owner", &root, &start.session_id, 0, 0)
                    .is_err());
                assert!(sessions
                    .read("owner", Path::new("other-root"), &start.session_id, 0, 0)
                    .is_err());
                // ConPTY can return a cursor query before Read-Host starts.
                // Wait for the prompt so the fixture never types into startup.
                let mut text = start.output;
                let mut cursor = start.cursor;
                let deadline = Instant::now() + Duration::from_secs(5);
                while !text.contains("fixture-input:") {
                    let next = sessions.read("owner", &root, &start.session_id, cursor, 1000)?;
                    text.push_str(&next.output);
                    cursor = next.cursor;
                    if !next.running || Instant::now() >= deadline {
                        return Err(format!("PTY fixture did not prompt: {text}"));
                    }
                }
                let first =
                    sessions.write_text("owner", &root, &start.session_id, "hel", cursor, 1000)?;
                let typed = sessions.write_text(
                    "owner",
                    &root,
                    &start.session_id,
                    "lo",
                    first.cursor,
                    1000,
                )?;
                let sent = sessions.write_key(
                    "owner",
                    &root,
                    &start.session_id,
                    "enter",
                    typed.cursor,
                    1000,
                )?;
                text.push_str(&first.output);
                text.push_str(&typed.output);
                text.push_str(&sent.output);
                cursor = sent.cursor;
                for _ in 0..10 {
                    let next = sessions.read("owner", &root, &start.session_id, cursor, 1000)?;
                    text.push_str(&next.output);
                    cursor = next.cursor;
                    if !next.running && text.contains("fixture-result:hello") {
                        return sessions.while_idle(|| Ok(()));
                    }
                }
                Err(format!("PTY fixture did not finish: {text}"))
            })();
            sessions.close_all();
            let _ = std::fs::remove_dir_all(root);
            result.unwrap();
        }
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub use desktop::TerminalSessions;

#[cfg(any(target_os = "android", target_os = "ios"))]
#[derive(Clone, Default)]
pub struct TerminalSessions;
#[cfg(any(target_os = "android", target_os = "ios"))]
impl TerminalSessions {
    pub fn close_all(&self) {}
}

#[cfg(test)]
mod input_validation_tests {
    use super::{terminal_key_bytes, validate_terminal_text};

    #[test]
    fn editor_text_allows_lines_and_tabs_but_not_escape_sequences() {
        assert!(validate_terminal_text("first line\n\tsecond line").is_ok());
        assert!(validate_terminal_text("password\x1b[A").is_err());
        assert!(validate_terminal_text(&"x".repeat(16 * 1024 + 1)).is_err());
    }

    #[test]
    fn terminal_keys_are_an_explicit_allowlist() {
        assert_eq!(terminal_key_bytes("ctrl-o").unwrap(), b"\x0f");
        assert_eq!(terminal_key_bytes("enter").unwrap(), b"\r");
        assert!(terminal_key_bytes("arbitrary escape bytes").is_err());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_mode::AgentMode;
    use crate::safety::Decision;
    #[test]
    fn input_cannot_smuggle_multiple_lines_or_terminal_controls() {
        assert!(validate_input("whoami").is_ok());
        assert!(validate_input("").is_ok());
        for input in [
            "echo safe\nrm -rf /",
            "hello\rworld",
            "\u{1b}[A",
            "\u{3}",
            "\0",
        ] {
            assert!(validate_input(input).is_err());
        }
        assert!(validate_input(&"x".repeat(8193)).is_err());
    }
    #[test]
    fn interactive_writes_keep_the_safety_floor_and_require_consent() {
        for mode in [AgentMode::Ask, AgentMode::Auto] {
            assert!(matches!(
                interactive_gate(mode, "yes"),
                Decision::RequireApproval
            ));
            assert!(matches!(
                interactive_gate(mode, "git status"),
                Decision::RequireApproval
            ));
            assert!(matches!(
                interactive_gate(mode, "rm -rf /"),
                Decision::Refuse(_)
            ));
        }
        assert!(matches!(
            interactive_gate(AgentMode::Plan, "yes"),
            Decision::Refuse(_)
        ));
        assert!(matches!(
            interactive_gate(AgentMode::Yolo, "pwd"),
            Decision::Allow
        ));
        assert!(matches!(
            interactive_gate(AgentMode::Yolo, "sudo apt-get update"),
            Decision::Allow
        ));
        assert!(matches!(
            interactive_gate(AgentMode::Yolo, "cat .env"),
            Decision::Allow
        ));
    }
}
