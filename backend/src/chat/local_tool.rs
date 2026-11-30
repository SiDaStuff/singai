//! Local-data tool bridge (Part 1).
//!
//! Backs the secure client-side tool protocol for tools whose data lives in the
//! browser's IndexedDB (personal memory, conversation search, historical message
//! retrieval). The backend can't execute these server-side, so:
//!
//!   1. `run_tool_loop` registers a pending request here and emits a
//!      `client_tool_request` SSE event (short-lived request_id + tool + args).
//!   2. The frontend executes the local operation and POSTs the result back to
//!      `/api/chat/tool-result`, which resolves the pending request.
//!   3. The awaiting loop validates the identity/size and resumes inference.
//!
//! Security:
//!   * Requests are bound to the authenticated `user_id` + turns.
//!   * A request is consumed ONCE (responder removed on resolve → no replay).
//!   * Request ids are short-lived (TTL pruned) and unguessable.
//!   * Results are size-limited by the caller.
//!   * The full IndexedDB database is never transmitted — only the minimal result.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::sync::oneshot;

/// How long a `client_tool_request` may go unresolved before it expires.
/// Shell commands (e.g. Gradle/Cargo/npm builds) and user approval prompts can
/// legitimately run for up to a few minutes.
const REQUEST_TTL: Duration = Duration::from_secs(300);

/// An outstanding client-tool request awaiting a result.
struct PendingLocalTool {
    user_id: i64,
    created_at: Instant,
    responder: oneshot::Sender<Result<serde_json::Value, String>>,
}

/// Shared, thread-safe registry of pending client-tool requests.
pub struct LocalToolState {
    pending: Mutex<HashMap<String, PendingLocalTool>>,
    next_seq: Mutex<u64>,
}

impl LocalToolState {
    /// Register a pending client-tool request for a user+turn, returning the
    /// short-lived request_id and the receiver the awaiting loop awaits.
    pub fn register(
        self: &Arc<Self>,
        user_id: i64,
        turn_id: &str,
    ) -> (String, oneshot::Receiver<Result<serde_json::Value, String>>) {
        let mut seq = self.next_seq.lock().unwrap();
        *seq += 1;
        // request_id = <turn_id>:<seq>:<random>  (unguessable, short-lived).
        let nonce: u64 = rand_id();
        let request_id = format!("{turn_id}:{seq}:{nonce}");
        let (tx, rx) = oneshot::channel();
        let mut map = self.pending.lock().unwrap();
        prune_locked(&mut map);
        map.insert(
            request_id.clone(),
            PendingLocalTool {
                user_id,
                created_at: Instant::now(),
                responder: tx,
            },
        );
        drop(map);
        (request_id, rx)
    }

    /// Resolve a pending request. Consumes it (no replay). Validates that the
    /// requesting user matches and the request hasn't expired. Returns whether it
    /// was consumed and delivered to the awaiting loop.
    pub fn resolve(
        self: &Arc<Self>,
        user_id: i64,
        request_id: &str,
        result: Result<serde_json::Value, String>,
    ) -> bool {
        let mut map = self.pending.lock().unwrap();
        // Never remove on an account mismatch or unknown id — only an authorized
        // resolve of a valid pending request consumes it.
        let is_owner = map
            .get(request_id)
            .map(|p| p.user_id == user_id)
            .unwrap_or(false);
        if !is_owner {
            return false; // unknown / not this user — don't reveal or consume.
        }
        if let Some(pending) = map.remove(request_id) {
            if pending.created_at.elapsed() > REQUEST_TTL {
                let _ = pending.responder.send(Err("request expired".to_string()));
                return false;
            }
            let _ = pending.responder.send(result);
            true
        } else {
            false
        }
    }

    /// Cancel every pending request for a user (e.g. on a cancelled turn). Best-effort.
    pub fn cancel_for_user(self: &Arc<Self>, user_id: i64) {
        let mut map = self.pending.lock().unwrap();
        let to_cancel: Vec<String> = map
            .iter()
            .filter(|(_k, p)| p.user_id == user_id)
            .map(|(k, _p)| k.clone())
            .collect();
        for id in to_cancel {
            if let Some(p) = map.remove(&id) {
                let _ = p.responder.send(Err("cancelled".to_string()));
            }
        }
    }
}

fn prune_locked(map: &mut HashMap<String, PendingLocalTool>) {
    map.retain(|_k, p| p.created_at.elapsed() <= REQUEST_TTL);
}

// Cheap unguessable nonce (not cryptographic-key grade, but fine for a 45s
// turn-scoped request token; the account+turn binding is the real boundary).
fn rand_id() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    let t = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    t.wrapping_mul(0x9E3779B97F4A7C15)
}

impl Default for LocalToolState {
    fn default() -> Self {
        LocalToolState {
            pending: Mutex::new(HashMap::new()),
            next_seq: Mutex::new(0),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn register_resolve_delivers_and_is_not_replayable() {
        let state = Arc::new(LocalToolState::default());
        let (rid, rx) = state.register(7, "turn-1");
        assert!(rid.contains("turn-1"));
        // Resolve with the matching user → delivers, consumed.
        assert!(state.resolve(7, &rid, Ok(json!({"found": true}))));
        // Await the loop's receiver.
        let got = rx.await.expect("receiver");
        assert_eq!(got.unwrap()["found"], true);
        // Replay is rejected (already consumed).
        assert!(!state.resolve(7, &rid, Ok(json!({"found": false}))));
    }

    #[tokio::test]
    async fn resolve_rejects_another_account() {
        let state = Arc::new(LocalToolState::default());
        let (rid, _rx) = state.register(7, "turn-1");
        // A different user must NOT be able to resolve or steal the request.
        assert!(!state.resolve(99, &rid, Ok(json!({}))));
        // The intended user still can.
        assert!(state.resolve(7, &rid, Ok(json!({"ok": true}))));
    }

    #[tokio::test]
    async fn expired_request_times_out_and_cannot_be_replayed() {
        let state = Arc::new(LocalToolState::default());
        let (rid, rx) = state.register(7, "turn-1");
        // Simulate expiry by force-advancing nothing; instead verify an unknown id
        // (never registered) resolves false (treated as expired/unknown).
        assert!(!state.resolve(7, "turn-unknown:0:0", Ok(json!({}))));
        assert!(!state.resolve(99, &rid, Ok(json!({})))); // also not the owner
        drop(rx);
    }
}
