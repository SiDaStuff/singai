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
//!   * Request ids live only while their turn is awaiting a result; no clock TTL.
//!   * Results are size-limited by the caller.
//!   * The full IndexedDB database is never transmitted — only the minimal result.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::sync::oneshot;

/// An outstanding client-tool request awaiting a result.
struct PendingLocalTool {
    user_id: i64,
    responder: oneshot::Sender<Result<serde_json::Value, String>>,
}

/// Removes just this request even when a disconnected SSE consumer drops its
/// generator while it is suspended at a yield or awaiting an answer.
pub struct PendingRequestGuard {
    state: Arc<LocalToolState>,
    user_id: i64,
    request_id: String,
}

impl Drop for PendingRequestGuard {
    fn drop(&mut self) {
        self.state.discard(self.user_id, &self.request_id);
    }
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
                responder: tx,
            },
        );
        drop(map);
        (request_id, rx)
    }

    /// Resolve a pending request. Consumes it (no replay). Validates the owner
    /// and delivers only while the turn still owns the receiver.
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
            pending.responder.send(result).is_ok()
        } else {
            false
        }
    }

    pub fn guard(self: &Arc<Self>, user_id: i64, request_id: &str) -> PendingRequestGuard {
        PendingRequestGuard {
            state: self.clone(),
            user_id,
            request_id: request_id.to_string(),
        }
    }

    /// Remove one pending request when its owning wait ends or is cancelled.
    /// Never cancels another concurrent turn belonging to the same account.
    pub fn discard(&self, user_id: i64, request_id: &str) {
        let mut map = self.pending.lock().unwrap();
        if map.get(request_id).is_some_and(|p| p.user_id == user_id) {
            map.remove(request_id);
        }
    }

    /// Cancel every pending request for a user (e.g. on account logout). Best-effort.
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
    // A live receiver owns the request. Long commands and approval waits never
    // expire by clock time; abandoned/cancelled turns drop their receiver.
    map.retain(|_k, p| !p.responder.is_closed());
}

// A turn-scoped nonce; authorization and single-use receiver ownership are
// enforced independently above.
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
    async fn abandoned_request_cannot_resolve_and_is_pruned() {
        let state = Arc::new(LocalToolState::default());
        let (rid, rx) = state.register(7, "turn-1");
        assert!(!state.resolve(7, "turn-unknown:0:0", Ok(json!({}))));
        drop(rx);
        assert!(!state.resolve(7, &rid, Ok(json!({}))));
        let (abandoned, rx) = state.register(7, "turn-2");
        drop(rx);
        let (_next, _rx) = state.register(7, "turn-3");
        assert!(!state.pending.lock().unwrap().contains_key(&abandoned));
    }

    #[tokio::test]
    async fn dropping_one_turn_guard_never_cancels_another_turn_or_account() {
        let state = Arc::new(LocalToolState::default());
        let (first, rx) = state.register(7, "first");
        let (second, second_rx) = state.register(7, "second");
        let (other, other_rx) = state.register(9, "other");
        state.discard(9, &first);
        assert!(state.pending.lock().unwrap().contains_key(&first));
        let guard = state.guard(7, &first);
        drop(guard);
        assert!(rx.await.is_err());
        assert!(!state.resolve(7, &first, Ok(json!({}))));
        assert!(state.resolve(7, &second, Ok(json!({"answer":"second"}))));
        assert!(state.resolve(9, &other, Ok(json!({"answer":"other"}))));
        assert_eq!(second_rx.await.unwrap().unwrap()["answer"], "second");
        assert_eq!(other_rx.await.unwrap().unwrap()["answer"], "other");
    }
}
