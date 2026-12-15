//! Extractors that read the session cookie and produce an authenticated user.
//!
//! The session token is carried in an HttpOnly cookie named `sing_session`.
//! We deliberately use a cookie (matching the spec's requirement for HttpOnly,
//! Secure, SameSite cookies and CSRF-safe credentialed CORS) rather than a
//! bearer header, but we also accept an `Authorization: Bearer <token>` header
//! as an alternative transport.

use async_trait::async_trait;
use axum::extract::FromRequestParts;
use axum::http::request::Parts;

use crate::auth::service::User;
use crate::auth::AuthService;
use crate::errors::ApiError;
use crate::AppState;

pub const SESSION_COOKIE: &str = "sing_session";
pub const SESSION_COOKIE_MAX_AGE_DAYS: u64 = 30;

fn extract_token(headers: &axum::http::HeaderMap) -> Option<String> {
    // 1. Authorization: Bearer <token>
    if let Some(auth) = headers.get(axum::http::header::AUTHORIZATION) {
        if let Ok(s) = auth.to_str() {
            if let Some(stripped) = s.strip_prefix("Bearer ") {
                if !stripped.is_empty() {
                    return Some(stripped.to_string());
                }
            }
        }
    }
    // 2. Cookie: sing_session=...
    if let Some(cookie) = headers.get(axum::http::header::COOKIE) {
        if let Ok(s) = cookie.to_str() {
            for pair in s.split(';') {
                let pair = pair.trim();
                if let Some((k, v)) = pair.split_once('=') {
                    if k.trim() == SESSION_COOKIE {
                        return Some(v.to_string());
                    }
                }
            }
        }
    }
    None
}

/// Extractor that authenticates a request from the session token.
///
/// If no valid token is present, resolves to `ApiError::Unauthorized`.
pub struct AuthUser(pub User);

#[async_trait]
impl FromRequestParts<AppState> for AuthUser {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let token = extract_token(&parts.headers)
            .ok_or_else(|| ApiError::unauthorized("authentication required"))?;

        let auth = AuthService::new(state.db.clone(), state.config.clone(), state.email.clone());

        let user = auth.user_for_session(&token).await?;
        Ok(AuthUser(user))
    }
}

/// Extractor mirroring [`AuthUser`] but requiring verified email for
/// verification-sensitive features after the account's 24-hour grace period.
/// Basic chat uses [`AuthUser`] and remains available while verification is
/// pending. Guest sessions cannot use these sensitive features.
pub struct VerifiedUser(pub User);

pub const EMAIL_VERIFICATION_GRACE_SECONDS: i64 = 24 * 60 * 60;

#[async_trait]
impl FromRequestParts<AppState> for VerifiedUser {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let AuthUser(user) = AuthUser::from_request_parts(parts, state).await?;
        if user.role == "guest"
            || (user.email_verified_at.is_none()
                && crate::auth::now_unix() - user.created_at >= EMAIL_VERIFICATION_GRACE_SECONDS)
        {
            return Err(ApiError::new(
                axum::http::StatusCode::FORBIDDEN,
                "email_not_verified",
                "Verify your email address before using this feature. Check your inbox for the \
                 verification link, or request a new one.",
            ));
        }
        Ok(VerifiedUser(user))
    }
}

/// Extractor that authenticates a request OR resolves to a guest (None).
/// Used by endpoints that show different content for logged-in vs logged-out
/// users (e.g. `/me` behavior) without hard-failing.
pub struct OptionalUser(pub Option<User>);

#[async_trait]
impl FromRequestParts<AppState> for OptionalUser {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let token = match extract_token(&parts.headers) {
            Some(t) => t,
            None => return Ok(OptionalUser(None)),
        };
        let auth = AuthService::new(state.db.clone(), state.config.clone(), state.email.clone());
        match auth.user_for_session(&token).await {
            Ok(u) => Ok(OptionalUser(Some(u))),
            Err(e) if e.status == axum::http::StatusCode::UNAUTHORIZED => Ok(OptionalUser(None)),
            Err(_) => Err(ApiError::unauthorized("authentication failed")),
        }
    }
}

/// Build the Set-Cookie string for a fresh session.
pub fn session_cookie(token: &str, secure: bool) -> String {
    let mut cookie = format!(
        "{SESSION_COOKIE}={token}; Path=/; HttpOnly; Max-Age={}; SameSite=Lax",
        SESSION_COOKIE_MAX_AGE_DAYS * 86400
    );
    if secure {
        cookie.push_str("; Secure");
    }
    cookie
}

/// Build the Set-Cookie string that clears the session cookie (logout).
pub fn clear_session_cookie(secure: bool) -> String {
    let mut cookie = format!("{SESSION_COOKIE}=; Path=/; HttpOnly; Max-Age=0; SameSite=Lax");
    if secure {
        cookie.push_str("; Secure");
    }
    cookie
}

/// True if the request is cross-site such that we should relax SameSite (we use
/// SameSite=Lax which is safe for the same-site credential flows we support).
pub fn is_secure(state: &AppState) -> bool {
    state.config.environment == crate::config::Environment::Production
}
