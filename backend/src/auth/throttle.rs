//! In-memory login throttling (brute-force / credential-stuffing defence).
//!
//! The reverse proxy applies a per-IP rate limit, but the backend is also
//! reachable directly (dev server, Tauri desktop, tests), so it enforces its own
//! per-account lockout: after [`MAX_FAILURES`] failed password attempts within
//! [`WINDOW`] the account is refused for [`LOCKOUT`]. Successful logins clear the
//! counters.
//!
//! The map is bounded: stale entries are pruned on every write and the total
//! number of tracked keys is capped, so a spray of distinct emails cannot grow it
//! without bound. This is intentionally a coarse lockout, not a distributed
//! limiter — it complements, and does not replace, the proxy's per-IP limit.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Failed attempts allowed within the window before a lockout.
pub const MAX_FAILURES: u32 = 5;
/// Sliding window over which failures are counted.
pub const WINDOW: Duration = Duration::from_secs(15 * 60);
/// How long the account stays locked once tripped.
pub const LOCKOUT: Duration = Duration::from_secs(15 * 60);
/// Hard cap on tracked keys (defensive bound on memory).
const MAX_KEYS: usize = 100_000;

#[derive(Debug, Clone)]
struct Entry {
    failures: u32,
    first_failure: Instant,
    locked_until: Option<Instant>,
}

/// Shared login throttle. Cheap to clone via `Arc`.
#[derive(Default)]
pub struct LoginThrottle {
    entries: Mutex<HashMap<String, Entry>>,
}

impl LoginThrottle {
    pub fn new() -> Self {
        Self::default()
    }

    /// If the key is currently locked out, return the remaining seconds so the
    /// caller can surface a retry hint. `Ok(())` means an attempt may proceed.
    pub fn check(&self, key: &str) -> Result<(), u64> {
        let map = self.entries.lock().unwrap();
        let Some(entry) = map.get(key) else {
            return Ok(());
        };
        let now = Instant::now();
        if let Some(until) = entry.locked_until {
            if until > now {
                return Err(until.duration_since(now).as_secs().max(1));
            }
        }
        Ok(())
    }

    /// Record a failed attempt. Trips the lockout once the window threshold is
    /// reached. Returns `true` if this failure caused (or extended) a lockout.
    pub fn record_failure(&self, key: &str) -> bool {
        let mut map = self.entries.lock().unwrap();
        let now = Instant::now();
        // Keep the normal insert path constant-time. Scanning the full map on
        // every failed login makes a spray of distinct identities quadratic.
        // Once the hard cap is reached, prune expired entries before deciding
        // whether an eviction is needed.
        if map.len() >= MAX_KEYS {
            prune(&mut map, now);
        }

        // Defensive cap: if we are at the key limit, evict the oldest entry before
        // inserting a new one so memory stays bounded under a spray of identities.
        if !map.contains_key(key) && map.len() >= MAX_KEYS {
            if let Some(oldest) = map
                .iter()
                .min_by_key(|(_, e)| e.first_failure)
                .map(|(k, _)| k.clone())
            {
                map.remove(&oldest);
            }
        }

        let entry = map.entry(key.to_string()).or_insert(Entry {
            failures: 0,
            first_failure: now,
            locked_until: None,
        });

        // If the counting window has elapsed since the first failure, restart it
        // (but keep an active lockout intact).
        let locked = entry.locked_until.is_some_and(|u| u > now);
        if !locked && now.duration_since(entry.first_failure) > WINDOW {
            entry.failures = 0;
            entry.first_failure = now;
        }

        entry.failures = entry.failures.saturating_add(1);
        if entry.failures >= MAX_FAILURES {
            entry.locked_until = Some(now + LOCKOUT);
            return true;
        }
        false
    }

    /// Clear all state for a key (called after a successful login).
    pub fn clear(&self, key: &str) {
        let mut map = self.entries.lock().unwrap();
        map.remove(key);
    }
}

/// Drop entries whose window has elapsed and that are not currently locked.
fn prune(map: &mut HashMap<String, Entry>, now: Instant) {
    map.retain(|_, e| {
        let locked = e.locked_until.is_some_and(|u| u > now);
        locked || now.duration_since(e.first_failure) <= WINDOW
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn locks_after_threshold_and_clears_on_success() {
        let t = LoginThrottle::new();
        for _ in 0..(MAX_FAILURES - 1) {
            assert!(!t.record_failure("a@b.com"));
            assert!(t.check("a@b.com").is_ok());
        }
        // The threshold failure trips the lockout.
        assert!(t.record_failure("a@b.com"));
        let retry = t.check("a@b.com").unwrap_err();
        assert!(retry >= 1);
        // A different key is unaffected.
        assert!(t.check("other@b.com").is_ok());
        // Successful login clears the lock.
        t.clear("a@b.com");
        assert!(t.check("a@b.com").is_ok());
    }

    #[test]
    fn bounded_under_many_keys() {
        let t = LoginThrottle::new();
        for i in 0..(MAX_KEYS + 50) {
            t.record_failure(&format!("u{i}@x.com"));
        }
        let len = t.entries.lock().unwrap().len();
        assert!(len <= MAX_KEYS, "map should stay bounded, got {len}");
    }
}
