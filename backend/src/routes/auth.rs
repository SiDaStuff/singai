//! Authentication routes.

use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};

use crate::auth::service::AuthService;
use crate::middleware::{clear_session_cookie, is_secure, session_cookie, AuthUser};
use crate::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/auth/register", post(register))
        .route("/api/auth/guest", post(create_guest))
        .route("/api/auth/claim-guest", post(claim_guest))
        .route("/api/auth/login", post(login))
        .route("/api/auth/logout", post(logout))
        .route("/api/auth/verify-email", post(verify_email))
        .route("/api/auth/resend-verification", post(resend_verification))
        .route(
            "/api/auth/request-password-reset",
            post(request_password_reset),
        )
        .route("/api/auth/reset-password", post(reset_password))
        .route("/api/auth/me", get(me))
        .route("/api/auth/me", delete(delete_own_account))
        .route("/api/auth/username", patch(update_username))
        .route("/api/auth/profile", patch(update_profile))
        .route("/api/auth/onboarding", post(complete_onboarding))
}

// ---------------------------------------------------------------------------
// DTOs
// ---------------------------------------------------------------------------
#[derive(Deserialize)]
struct RegisterReq {
    username: String,
    email: String,
    password: String,
}

#[derive(Deserialize)]
struct GuestReq {
    personality: String,
}

#[derive(Deserialize)]
struct ClaimGuestReq {
    email: String,
    password: String,
}

#[derive(Deserialize)]
struct LoginReq {
    email: String,
    password: String,
}

#[derive(Deserialize)]
struct VerifyEmailReq {
    token: String,
}

#[derive(Deserialize)]
struct ResendVerificationReq {
    email: String,
}

#[derive(Deserialize)]
struct RequestResetReq {
    email: String,
}

#[derive(Deserialize)]
struct UsernameReq {
    username: String,
}

#[derive(Deserialize)]
struct ProfileReq {
    /// Human display name (separate from the unique username).
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    personality: Option<String>,
    #[serde(default)]
    personalization_enabled: Option<bool>,
    /// Preferred language (short tag, e.g. "en", "es", "ja").
    #[serde(default)]
    preferred_language: Option<String>,
}

#[derive(Deserialize)]
struct OnboardingReq {
    personality: String,
    #[serde(default = "default_true")]
    personalization_enabled: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Deserialize)]
struct ResetReq {
    token: String,
    password: String,
}

#[derive(Serialize)]
struct AuthResponse {
    user: UserDto,
    /// Raw session token, included ONLY for desktop/webview origins (Tauri) that
    /// cannot receive the HttpOnly cookie across a cross-site fetch. The browser
    /// web app never receives this (it stays HttpOnly-cookie-only), so the token
    /// is not exposed to XSS in the web surface.
    #[serde(skip_serializing_if = "Option::is_none")]
    token: Option<String>,
}

impl AuthResponse {
    /// Attach the raw session token iff the request came from a trusted desktop
    /// (Tauri) origin. `origin` is the request's `Origin` header (lowercased).
    fn for_request(user: UserDto, token: Option<&str>, origin: Option<&str>) -> Self {
        let desktop = origin.map(|o| o.to_ascii_lowercase()).is_some_and(|o| {
            o == "http://tauri.localhost" // Windows
                || o == "tauri://localhost" // macOS/Linux
                || o == "https://tauri.localhost"
                || o.ends_with(".tauri.localhost")
        });
        AuthResponse {
            user,
            token: if desktop {
                token.map(str::to_string)
            } else {
                None
            },
        }
    }
}

#[derive(Serialize)]
struct UserDto {
    id: i64,
    email: String,
    username: String,
    /// Human display name, separate from the unique username.
    name: String,
    role: String,
    email_verified: bool,
    /// Whether onboarding (terms, privacy, personality, personalization) is done.
    onboarding_completed: bool,
    personality: String,
    personalization_enabled: bool,
    /// The account's preferred language (short tag, e.g. "en", "es", "ja").
    preferred_language: String,
}

impl From<crate::auth::service::User> for UserDto {
    fn from(u: crate::auth::service::User) -> Self {
        UserDto {
            id: u.id,
            email: u.email,
            username: u.username,
            name: u.name,
            role: u.role,
            email_verified: u.email_verified_at.is_some(),
            onboarding_completed: u.onboarding_completed_at.is_some(),
            personality: u.personality,
            personalization_enabled: u.personalization_enabled,
            preferred_language: u.preferred_language,
        }
    }
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------
async fn register(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<RegisterReq>,
) -> Result<Response, crate::errors::ApiError> {
    let auth = AuthService::new(state.db.clone(), state.config.clone(), state.email.clone());
    let user = auth
        .register(&body.username, &body.email, &body.password)
        .await?;

    // Auto-login: create a session and set the cookie.
    let (token, _) = auth.login(&body.email, &body.password).await?;
    let cookie = session_cookie(&token, is_secure(&state));
    let origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok());

    let response =
        Json(AuthResponse::for_request(user.into(), Some(&token), origin)).into_response();
    let mut response = response;
    response
        .headers_mut()
        .insert(header::SET_COOKIE, cookie.parse().expect("valid cookie"));
    Ok(response)
}

async fn create_guest(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<GuestReq>,
) -> Result<Response, crate::errors::ApiError> {
    let auth = AuthService::new(state.db.clone(), state.config.clone(), state.email.clone());
    let (user, token) = auth.create_guest(&body.personality).await?;
    let cookie = session_cookie(&token, is_secure(&state));
    let origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok());

    let response =
        Json(AuthResponse::for_request(user.into(), Some(&token), origin)).into_response();
    let mut response = response;
    response
        .headers_mut()
        .insert(header::SET_COOKIE, cookie.parse().expect("valid cookie"));
    Ok(response)
}

async fn claim_guest(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(body): Json<ClaimGuestReq>,
) -> Result<Json<AuthResponse>, crate::errors::ApiError> {
    let auth = AuthService::new(state.db.clone(), state.config.clone(), state.email.clone());
    let claimed = auth
        .claim_guest(user.id, &body.email, &body.password)
        .await?;
    Ok(Json(AuthResponse {
        user: claimed.into(),
        token: None,
    }))
}

async fn login(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<LoginReq>,
) -> Result<Response, crate::errors::ApiError> {
    // Per-account throttle: refuse early if the account is locked out from recent
    // failed attempts, and record failures so repeated guesses trip a lockout.
    let key = body.email.trim().to_ascii_lowercase();
    if let Err(retry_after) = state.login_throttle.check(&key) {
        return Err(crate::errors::ApiError::new(
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limited",
            format!("Too many failed sign-in attempts. Try again in about {retry_after} seconds."),
        ));
    }

    let auth = AuthService::new(state.db.clone(), state.config.clone(), state.email.clone());
    let (token, user_id) = match auth.login(&body.email, &body.password).await {
        Ok(v) => {
            state.login_throttle.clear(&key);
            v
        }
        Err(e) => {
            // Only a bad-password / unknown-account failure is a "guess"; don't
            // penalize a suspended account or a transient server error.
            if e.status == StatusCode::UNAUTHORIZED {
                state.login_throttle.record_failure(&key);
            }
            return Err(e);
        }
    };
    let user = auth.user_for_session_by_id(user_id).await?;
    let cookie = session_cookie(&token, is_secure(&state));
    let origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok());

    let response =
        Json(AuthResponse::for_request(user.into(), Some(&token), origin)).into_response();
    let mut response = response;
    response
        .headers_mut()
        .insert(header::SET_COOKIE, cookie.parse().expect("valid cookie"));
    Ok(response)
}

async fn logout(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Response, crate::errors::ApiError> {
    // Extract raw token from cookie/header to revoke server-side.
    let token = extract_raw_token(&headers);
    if let Some(t) = token {
        let auth = AuthService::new(state.db.clone(), state.config.clone(), state.email.clone());
        let _ = auth.logout(&t).await; // best-effort
    }
    let mut response = StatusCode::NO_CONTENT.into_response();
    response.headers_mut().insert(
        header::SET_COOKIE,
        clear_session_cookie(is_secure(&state))
            .parse()
            .expect("valid cookie"),
    );
    Ok(response)
}

async fn verify_email(
    State(state): State<AppState>,
    Json(body): Json<VerifyEmailReq>,
) -> Result<StatusCode, crate::errors::ApiError> {
    let auth = AuthService::new(state.db, state.config, state.email);
    auth.verify_email(&body.token).await?;
    Ok(StatusCode::OK)
}

async fn resend_verification(
    State(state): State<AppState>,
    Json(body): Json<ResendVerificationReq>,
) -> Result<StatusCode, crate::errors::ApiError> {
    let auth = AuthService::new(state.db, state.config, state.email);
    // Always succeed regardless of whether the account exists (anti-enumeration).
    if let Ok(user) = auth.user_by_email_request(&body.email).await {
        let _ = auth.send_verification(user.id).await;
    }
    Ok(StatusCode::OK)
}

async fn request_password_reset(
    State(state): State<AppState>,
    Json(body): Json<RequestResetReq>,
) -> Result<StatusCode, crate::errors::ApiError> {
    let auth = AuthService::new(state.db, state.config, state.email);
    auth.request_password_reset(&body.email).await?;
    Ok(StatusCode::OK)
}

async fn reset_password(
    State(state): State<AppState>,
    Json(body): Json<ResetReq>,
) -> Result<StatusCode, crate::errors::ApiError> {
    let auth = AuthService::new(state.db, state.config, state.email);
    auth.reset_password(&body.token, &body.password).await?;
    Ok(StatusCode::OK)
}

async fn me(AuthUser(user): AuthUser) -> Result<Json<AuthResponse>, crate::errors::ApiError> {
    Ok(Json(AuthResponse {
        user: user.into(),
        token: None,
    }))
}

async fn update_username(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(body): Json<UsernameReq>,
) -> Result<Json<AuthResponse>, crate::errors::ApiError> {
    let auth = AuthService::new(state.db, state.config, state.email);
    auth.update_username(user.id, &body.username).await?;
    let updated = auth.user_for_session_by_id(user.id).await?;
    Ok(Json(AuthResponse {
        user: updated.into(),
        token: None,
    }))
}

/// Update the display name, agent personality, and/or personalization preference.
async fn update_profile(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(body): Json<ProfileReq>,
) -> Result<Json<AuthResponse>, crate::errors::ApiError> {
    let auth = AuthService::new(state.db, state.config, state.email);
    if let Some(name) = body.name.as_deref() {
        auth.update_name(user.id, name).await?;
    }
    if body.personality.is_some()
        || body.personalization_enabled.is_some()
        || body.preferred_language.is_some()
    {
        auth.update_preferences(
            user.id,
            body.personality.as_deref(),
            body.personalization_enabled,
            body.preferred_language.as_deref(),
        )
        .await?;
    }
    let updated = auth.user_for_session_by_id(user.id).await?;
    Ok(Json(AuthResponse {
        user: updated.into(),
        token: None,
    }))
}

/// Complete onboarding (terms + privacy acceptance, personality, personalization).
async fn complete_onboarding(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
    Json(body): Json<OnboardingReq>,
) -> Result<Json<AuthResponse>, crate::errors::ApiError> {
    let auth = AuthService::new(state.db, state.config, state.email);
    auth.complete_onboarding(user.id, &body.personality, body.personalization_enabled)
        .await?;
    let updated = auth.user_for_session_by_id(user.id).await?;
    Ok(Json(AuthResponse {
        user: updated.into(),
        token: None,
    }))
}

async fn delete_own_account(
    State(state): State<AppState>,
    AuthUser(user): AuthUser,
) -> Result<Response, crate::errors::ApiError> {
    // Delete the user + cascading records, then clear the cookie.
    sqlx::query("DELETE FROM users WHERE id = ?")
        .bind(user.id)
        .execute(&state.db)
        .await
        .map_err(|_| crate::errors::ApiError::internal())?;

    let mut response = StatusCode::OK.into_response();
    response.headers_mut().insert(
        header::SET_COOKIE,
        clear_session_cookie(is_secure(&state))
            .parse()
            .expect("valid cookie"),
    );
    Ok(response)
}

fn extract_raw_token(headers: &HeaderMap) -> Option<String> {
    if let Some(auth) = headers.get(header::AUTHORIZATION) {
        if let Ok(s) = auth.to_str() {
            if let Some(stripped) = s.strip_prefix("Bearer ") {
                return Some(stripped.to_string());
            }
        }
    }
    if let Some(cookie) = headers.get(header::COOKIE) {
        if let Ok(s) = cookie.to_str() {
            for pair in s.split(';') {
                let pair = pair.trim();
                if let Some((k, v)) = pair.split_once('=') {
                    if k.trim() == crate::middleware::SESSION_COOKIE {
                        return Some(v.to_string());
                    }
                }
            }
        }
    }
    None
}
