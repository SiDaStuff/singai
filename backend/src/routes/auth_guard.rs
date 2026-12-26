//! Bounded, per-process admission control for expensive identity operations.
//! No request bodies, email addresses or raw client IPs are logged or persisted.
use axum::{
    extract::{ConnectInfo, Request, State},
    http::{header, HeaderMap},
    middleware::Next,
    response::{IntoResponse, Response},
};
use std::{
    collections::{hash_map::RandomState, HashMap, VecDeque},
    hash::BuildHasher,
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const WINDOW: Duration = Duration::from_secs(15 * 60);
const MAX_BUCKETS: usize = 32_768;

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
enum Action {
    NewAccount,
    Guest,
    Login,
    Recovery,
    GoogleStart,
}

impl Action {
    fn route(path: &str) -> Option<Self> {
        Some(match path {
            "/api/auth/register" | "/api/auth/claim-guest" => Self::NewAccount,
            "/api/auth/guest" => Self::Guest,
            "/api/auth/login" => Self::Login,
            "/api/auth/google/start" => Self::GoogleStart,
            "/api/auth/request-password-reset"
            | "/api/auth/resend-verification"
            | "/api/auth/reset-password"
            | "/api/auth/verify-email" => Self::Recovery,
            _ => return None,
        })
    }
    fn limit(self) -> usize {
        match self {
            Self::NewAccount => 8,
            Self::Guest => 6,
            Self::Login => 40,
            Self::Recovery => 12,
            Self::GoogleStart => 20,
        }
    }
}

#[derive(Default)]
struct Buckets {
    history: HashMap<(Action, u64), VecDeque<Instant>>,
    last_prune: Option<Instant>,
}

#[derive(Default)]
pub(super) struct AuthGuard {
    peers: Mutex<Buckets>,
    hash: RandomState,
    proxies: Vec<IpAddr>,
}

impl AuthGuard {
    pub(super) fn configured() -> Arc<Self> {
        let proxies = std::env::var("SING_TRUSTED_PROXY_IPS")
            .unwrap_or_default()
            .split(',')
            .filter_map(|value| value.trim().parse::<IpAddr>().ok())
            .map(|ip| ip.to_canonical())
            .collect();
        Arc::new(Self {
            proxies,
            ..Self::default()
        })
    }

    fn key(&self, peer: Option<IpAddr>, headers: &HeaderMap) -> u64 {
        let Some(peer) = peer else {
            return self.hash.hash_one("no-peer");
        };
        let peer = peer.to_canonical();
        // The bundled nginx config overwrites X-Real-IP. Trust that single
        // field only when explicitly configured for this exact socket peer.
        let addr = if self.proxies.contains(&peer) {
            headers
                .get("x-real-ip")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.parse::<IpAddr>().ok())
                .map(|a| a.to_canonical())
                .unwrap_or(peer)
        } else {
            peer
        };
        match addr {
            IpAddr::V4(v4) => self.hash.hash_one(v4.octets()),
            IpAddr::V6(v6) => self.hash.hash_one(&v6.octets()[..8]),
        }
    }

    fn check(&self, action: Action, key: u64, now: Instant) -> Result<(), u64> {
        let mut buckets = self.peers.lock().unwrap_or_else(|e| e.into_inner());
        if buckets
            .last_prune
            .is_none_or(|last| now.duration_since(last) >= Duration::from_secs(60))
        {
            buckets.history.retain(|_, times| {
                times
                    .back()
                    .is_some_and(|last| now.duration_since(*last) < WINDOW)
            });
            buckets.last_prune = Some(now);
        }
        let key = (action, key);
        if buckets.history.len() >= MAX_BUCKETS && !buckets.history.contains_key(&key) {
            return Err(60);
        }
        let times = buckets.history.entry(key).or_default();
        while times
            .front()
            .is_some_and(|time| now.duration_since(*time) >= WINDOW)
        {
            times.pop_front();
        }
        if times.len() >= action.limit() {
            return Err((WINDOW - now.duration_since(times[0])).as_secs() + 1);
        }
        times.push_back(now);
        Ok(())
    }
}

pub(super) async fn limit_auth(
    State(guard): State<Arc<AuthGuard>>,
    request: Request,
    next: Next,
) -> Response {
    if let Some(action) = Action::route(request.uri().path()) {
        let peer = request
            .extensions()
            .get::<ConnectInfo<SocketAddr>>()
            .map(|info| info.0.ip());
        let key = guard.key(peer, request.headers());
        if let Err(seconds) = guard.check(action, key, Instant::now()) {
            let mut response = crate::errors::ApiError::too_many_requests(format!(
                "Too many account requests from this network. Try again in {seconds} seconds."
            ))
            .into_response();
            response
                .headers_mut()
                .insert(header::RETRY_AFTER, seconds.into());
            return response;
        }
    }
    next.run(request).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_per_network_and_action_with_a_sliding_expiry() {
        let guard = AuthGuard::default();
        let now = Instant::now();
        for _ in 0..Action::Guest.limit() {
            guard.check(Action::Guest, 1, now).unwrap();
        }
        assert!(guard.check(Action::Guest, 1, now).is_err());
        assert!(guard.check(Action::Guest, 2, now).is_ok());
        assert!(guard.check(Action::Login, 1, now).is_ok());
        assert!(guard.check(Action::Guest, 1, now + WINDOW).is_ok());
        assert_eq!(guard.peers.lock().unwrap().history.len(), 1);
    }
    #[test]
    fn trusted_proxy_and_network_grouping() {
        let mut guard = AuthGuard::default();
        let mut headers = HeaderMap::new();
        let key = |guard: &AuthGuard, addr: &str, headers: &HeaderMap| {
            guard.key(Some(addr.parse().unwrap()), headers)
        };
        let peer = key(&guard, "127.0.0.1", &headers);
        assert_eq!(peer, key(&guard, "::ffff:127.0.0.1", &headers));
        assert_eq!(
            key(&guard, "2001:db8::100", &headers),
            key(&guard, "2001:db8::abcd", &headers)
        );
        headers.insert("x-real-ip", "192.0.2.1".parse().unwrap());
        assert_eq!(key(&guard, "127.0.0.1", &headers), peer);
        guard.proxies.push("127.0.0.1".parse().unwrap());
        assert_eq!(
            key(&guard, "127.0.0.1", &headers),
            key(&guard, "192.0.2.1", &headers)
        );
    }
}
