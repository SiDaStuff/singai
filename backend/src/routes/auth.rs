//! Authentication routes.

use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post};
use axum::{Json, Router};
use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::auth::service::AuthService;
use crate::auth::tokens;
use crate::middleware::{clear_session_cookie, is_secure, session_cookie, AuthUser, OptionalUser};
use crate::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/auth/register", post(register))
        .route("/api/auth/guest", post(create_guest))
        .route("/api/auth/claim-guest", post(claim_guest))
        .route("/api/auth/login", post(login))
        .route("/api/auth/google/start", post(google_start))
        .route("/api/auth/google/callback", get(google_callback))
        .route("/api/auth/google/poll", post(google_poll))
        .route("/api/auth/logout", post(logout))
        .route("/api/auth/verify-email", post(verify_email))
        .route("/api/auth/resend-verification", post(resend_verification))
        .route(
            "/api/auth/request-password-reset",
            post(request_password_reset),
        )
        .route("/api/auth/reset-password", post(reset_password))
        // The SPA uses this quiet session probe on initial load so an anonymous
        // visitor receives 204 instead of a console-visible 401 from /auth/me.
        .route("/api/auth/session", get(session))
        .route("/api/auth/me", get(me))
        .route("/api/auth/me", delete(delete_own_account))
        .route("/api/auth/username", patch(update_username))
        .route("/api/auth/profile", patch(update_profile))
        .route("/api/auth/onboarding", post(complete_onboarding))
        .route_layer(axum::middleware::from_fn_with_state(
            super::auth_guard::AuthGuard::configured(),
            super::auth_guard::limit_auth,
        ))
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
    #[serde(default)]
    terms_accepted: bool,
}

#[derive(Deserialize)]
struct LoginReq {
    email: String,
    password: String,
}

#[derive(Deserialize)]
struct GoogleStartReq {
    intent: String,
    #[serde(default)]
    terms_accepted: bool,
    #[serde(default = "default_personality")]
    personality: String,
    #[serde(default = "default_true")]
    personalization_enabled: bool,
}

fn default_personality() -> String {
    "balanced".to_string()
}

#[derive(Serialize)]
struct GoogleStartResp {
    authorization_url: String,
    flow_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    poll_secret: Option<String>,
    desktop: bool,
}

#[derive(Deserialize)]
struct GoogleCallbackQuery {
    state: Option<String>,
    code: Option<String>,
    error: Option<String>,
}

#[derive(Deserialize)]
struct GooglePollReq {
    flow_id: String,
    poll_secret: String,
}

#[derive(Serialize)]
struct GooglePollResp {
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    user: Option<UserDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    token: Option<String>,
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
        AuthResponse {
            user,
            token: if is_desktop_origin(origin) {
                token.map(str::to_string)
            } else {
                None
            },
        }
    }
}

fn is_desktop_origin(origin: Option<&str>) -> bool {
    origin.map(str::to_ascii_lowercase).is_some_and(|origin| {
        origin == "http://tauri.localhost"
            || origin == "tauri://localhost"
            || origin == "https://tauri.localhost"
            || origin.ends_with(".tauri.localhost")
            // Exact loopback origins used by the Workspace Tauri dev webview.
            // Keep these narrow so the regular browser app is never treated as desktop.
            || origin == "http://localhost:1420"
            || origin == "http://127.0.0.1:1420"
    })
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
    // The validated account was created by this request. Issue a session
    // directly and avoid repeating the expensive password hash.
    let token = auth.create_session_token(user.id).await?;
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
    if !body.terms_accepted {
        return Err(crate::errors::ApiError::new(
            StatusCode::BAD_REQUEST,
            "consent_required",
            "Accept the Terms of Service and Privacy Policy before creating an account.",
        ));
    }
    let auth = AuthService::new(state.db.clone(), state.config.clone(), state.email.clone());
    let claimed = auth
        .claim_guest(user.id, &body.email, &body.password)
        .await?;
    auth.complete_onboarding(
        claimed.id,
        &claimed.personality,
        claimed.personalization_enabled,
    )
    .await?;
    Ok(Json(AuthResponse {
        user: auth.user_for_session_by_id(claimed.id).await?.into(),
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
    let key = body.email.trim().to_lowercase();
    if key.len() > 254 || body.password.len() > 512 {
        return Err(crate::errors::ApiError::unauthorized(
            "invalid email or password",
        ));
    }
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

async fn google_start(
    State(state): State<AppState>,
    headers: HeaderMap,
    OptionalUser(user): OptionalUser,
    Json(body): Json<GoogleStartReq>,
) -> Result<Json<GoogleStartResp>, crate::errors::ApiError> {
    if !state.config.google_oauth.is_configured() {
        return Err(crate::errors::ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "google_sign_in_unavailable",
            "Google sign-in is not configured on this server.",
        ));
    }
    if body.intent != "signup" && body.intent != "login" {
        return Err(crate::errors::ApiError::bad_request(
            "invalid Google sign-in intent",
        ));
    }
    if body.intent == "signup" && !body.terms_accepted {
        return Err(crate::errors::ApiError::bad_request(
            "accept the Terms of Service and Privacy Policy to create an account",
        ));
    }
    let personality = crate::auth::service::validate_personality(&body.personality)?;
    let desktop = is_desktop_origin(
        headers
            .get(header::ORIGIN)
            .and_then(|value| value.to_str().ok()),
    );
    let flow_id = tokens::generate_token();
    let nonce = tokens::generate_token();
    let code_verifier = tokens::generate_token();
    let code_challenge = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .encode(Sha256::digest(code_verifier.as_bytes()));
    let poll_secret = tokens::generate_token();
    let state_hash = tokens::hash_token(&flow_id);
    let nonce_hash = tokens::hash_token(&nonce);
    let poll_secret_hash = tokens::hash_token(&poll_secret);
    let now = crate::auth::now_unix();

    sqlx::query("DELETE FROM google_oauth_flows WHERE expires_at <= ?")
        .bind(now)
        .execute(&state.db)
        .await
        .map_err(|_| crate::errors::ApiError::internal())?;
    sqlx::query(
        "INSERT INTO google_oauth_flows
         (state_hash, nonce_hash, code_verifier, poll_secret_hash, user_id, intent,
          client_type, terms_accepted, personality, personalization, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&state_hash)
    .bind(&nonce_hash)
    .bind(&code_verifier)
    .bind(&poll_secret_hash)
    .bind(
        user.filter(|user| user.role == "guest" && body.intent == "signup")
            .map(|user| user.id),
    )
    .bind(&body.intent)
    .bind(if desktop { "desktop" } else { "web" })
    .bind(body.terms_accepted as i64)
    .bind(&personality)
    .bind(body.personalization_enabled as i64)
    .bind(now + 600)
    .bind(now)
    .execute(&state.db)
    .await
    .map_err(|_| crate::errors::ApiError::internal())?;

    let client_id = state
        .config
        .google_oauth
        .client_id
        .as_deref()
        .expect("Google OAuth config validated");
    let redirect_uri = state
        .config
        .google_oauth
        .redirect_uri
        .as_deref()
        .expect("Google OAuth config validated");
    let mut authorization_url = url::Url::parse("https://accounts.google.com/o/oauth2/v2/auth")
        .map_err(|_| crate::errors::ApiError::internal())?;
    authorization_url.query_pairs_mut().extend_pairs([
        ("client_id", client_id),
        ("redirect_uri", redirect_uri),
        ("response_type", "code"),
        ("scope", "openid email profile"),
        ("state", flow_id.as_str()),
        ("nonce", nonce.as_str()),
        ("code_challenge", code_challenge.as_str()),
        ("code_challenge_method", "S256"),
        ("prompt", "select_account"),
    ]);

    Ok(Json(GoogleStartResp {
        authorization_url: authorization_url.to_string(),
        flow_id,
        poll_secret: desktop.then_some(poll_secret),
        desktop,
    }))
}

type GoogleFlowRow = (
    String,
    Option<i64>,
    String,
    String,
    i64,
    String,
    i64,
    String,
    String,
    Option<i64>,
    i64,
    String,
);

async fn google_callback(
    State(state): State<AppState>,
    Query(query): Query<GoogleCallbackQuery>,
) -> Response {
    let state_value = match query.state.as_deref() {
        Some(value) if !value.is_empty() && value.len() <= 512 => value,
        _ => return google_callback_error(&state, None, None, "invalid_state"),
    };
    let state_hash = tokens::hash_token(state_value);
    let flow: GoogleFlowRow = match sqlx::query_as(
        "SELECT nonce_hash, user_id, intent, client_type, terms_accepted, personality,
                personalization, poll_secret_hash, status, result_user_id, expires_at,
                code_verifier
         FROM google_oauth_flows WHERE state_hash = ?",
    )
    .bind(&state_hash)
    .fetch_optional(&state.db)
    .await
    {
        Ok(Some(flow)) => flow,
        Ok(None) => return google_callback_error(&state, None, None, "invalid_state"),
        Err(_) => return google_callback_error(&state, None, None, "oauth_failed"),
    };
    let client_type = flow.3.as_str();
    if query.error.is_some() {
        mark_google_flow_failed(&state, &state_hash, "access_denied").await;
        return google_callback_error(&state, Some(client_type), Some(&flow.2), "access_denied");
    }
    let code = match query.code.as_deref() {
        Some(code) if !code.is_empty() && code.len() <= 4096 => code,
        _ => {
            mark_google_flow_failed(&state, &state_hash, "invalid_response").await;
            return google_callback_error(
                &state,
                Some(client_type),
                Some(&flow.2),
                "invalid_response",
            );
        }
    };
    if flow.8 != "pending" || flow.10 <= crate::auth::now_unix() {
        mark_google_flow_failed(&state, &state_hash, "expired_flow").await;
        return google_callback_error(&state, Some(client_type), Some(&flow.2), "expired_flow");
    }
    let claimed = sqlx::query(
        "UPDATE google_oauth_flows SET status = 'processing'
         WHERE state_hash = ? AND status = 'pending' AND expires_at > ?",
    )
    .bind(&state_hash)
    .bind(crate::auth::now_unix())
    .execute(&state.db)
    .await;
    if !claimed.is_ok_and(|result| result.rows_affected() == 1) {
        return google_callback_error(&state, Some(client_type), Some(&flow.2), "expired_flow");
    }

    let result = exchange_and_authenticate_google(&state, code, &flow).await;
    let user = match result {
        Ok(user) => user,
        Err(error) => {
            tracing::warn!(error = %error, "Google OAuth callback failed");
            mark_google_flow_failed(&state, &state_hash, error.code).await;
            return google_callback_error(&state, Some(client_type), Some(&flow.2), error.code);
        }
    };

    if client_type == "desktop" {
        let updated = sqlx::query(
            "UPDATE google_oauth_flows
             SET status = 'completed', result_user_id = ?, code_verifier = ''
             WHERE state_hash = ? AND status = 'processing'",
        )
        .bind(user.id)
        .bind(&state_hash)
        .execute(&state.db)
        .await;
        if !updated.is_ok_and(|result| result.rows_affected() == 1) {
            mark_google_flow_failed(&state, &state_hash, "oauth_failed").await;
            return google_callback_error(&state, Some(client_type), Some(&flow.2), "oauth_failed");
        }
        return google_callback_success(true);
    }

    let auth = AuthService::new(state.db.clone(), state.config.clone(), state.email.clone());
    let token = match auth.create_session_token(user.id).await {
        Ok(token) => token,
        Err(error) => {
            tracing::error!(error = %error, "could not create Google OAuth session");
            mark_google_flow_failed(&state, &state_hash, "oauth_failed").await;
            return google_callback_error(&state, Some(client_type), Some(&flow.2), "oauth_failed");
        }
    };
    delete_google_flow(&state, &state_hash).await;
    let redirect_to = if flow.2 == "signup" {
        format!(
            "{}/#/starting",
            state.config.app_base_url.trim_end_matches('/')
        )
    } else {
        format!("{}/#/", state.config.app_base_url.trim_end_matches('/'))
    };
    let mut response = axum::response::Redirect::temporary(&redirect_to).into_response();
    if let Ok(cookie) = session_cookie(&token, is_secure(&state)).parse() {
        response.headers_mut().insert(header::SET_COOKIE, cookie);
    }
    no_store(response)
}

async fn exchange_and_authenticate_google(
    state: &AppState,
    code: &str,
    flow: &GoogleFlowRow,
) -> Result<crate::auth::service::User, crate::errors::ApiError> {
    let client_id = state
        .config
        .google_oauth
        .client_id
        .as_deref()
        .expect("Google OAuth config validated");
    let client_secret = state
        .config
        .google_oauth
        .client_secret
        .as_deref()
        .expect("Google OAuth config validated");
    let redirect_uri = state
        .config
        .google_oauth
        .redirect_uri
        .as_deref()
        .expect("Google OAuth config validated");
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|_| crate::errors::ApiError::internal())?;
    let token_response = client
        .post("https://oauth2.googleapis.com/token")
        .form(&[
            ("code", code),
            ("client_id", client_id),
            ("client_secret", client_secret),
            ("redirect_uri", redirect_uri),
            ("grant_type", "authorization_code"),
            ("code_verifier", flow.11.as_str()),
        ])
        .send()
        .await
        .map_err(|_| {
            crate::errors::ApiError::unauthorized("Google sign-in could not be completed")
        })?;
    if !token_response.status().is_success() {
        return Err(crate::errors::ApiError::new(
            StatusCode::BAD_GATEWAY,
            "google_exchange_failed",
            "Google could not complete sign-in. Try again or use email.",
        ));
    }
    let token_response: GoogleTokenResponse = token_response.json().await.map_err(|_| {
        crate::errors::ApiError::unauthorized("Google sign-in could not be completed")
    })?;
    let id_token = token_response.id_token.ok_or_else(|| {
        crate::errors::ApiError::unauthorized("Google did not return an ID token")
    })?;
    let header = jsonwebtoken::decode_header(&id_token)
        .map_err(|_| crate::errors::ApiError::unauthorized("Google ID token is invalid"))?;
    let kid = header
        .kid
        .ok_or_else(|| crate::errors::ApiError::unauthorized("Google ID token is invalid"))?;
    let jwks: jsonwebtoken::jwk::JwkSet = client
        .get("https://www.googleapis.com/oauth2/v3/certs")
        .send()
        .await
        .map_err(|_| crate::errors::ApiError::internal())?
        .error_for_status()
        .map_err(|_| crate::errors::ApiError::internal())?
        .json()
        .await
        .map_err(|_| crate::errors::ApiError::internal())?;
    let jwk = jwks
        .find(&kid)
        .ok_or_else(|| crate::errors::ApiError::unauthorized("Google ID token is invalid"))?;
    let decoding_key = jsonwebtoken::DecodingKey::from_jwk(jwk)
        .map_err(|_| crate::errors::ApiError::unauthorized("Google ID token is invalid"))?;
    let mut validation = jsonwebtoken::Validation::new(jsonwebtoken::Algorithm::RS256);
    validation.set_audience(&[client_id]);
    validation.set_issuer(&["https://accounts.google.com", "accounts.google.com"]);
    let claims = jsonwebtoken::decode::<GoogleClaims>(&id_token, &decoding_key, &validation)
        .map_err(|_| crate::errors::ApiError::unauthorized("Google ID token is invalid"))?
        .claims;
    if !claims.email_verified || tokens::hash_token(&claims.nonce) != flow.0 {
        return Err(crate::errors::ApiError::unauthorized(
            "Google account verification failed",
        ));
    }

    let auth = AuthService::new(state.db.clone(), state.config.clone(), state.email.clone());
    auth.authenticate_google(crate::auth::service::GoogleAuthRequest {
        subject: &claims.sub,
        email: &claims.email,
        display_name: claims.name.as_deref(),
        guest_user_id: flow.1,
        intent: &flow.2,
        terms_accepted: flow.4 != 0,
        personality: &flow.5,
        personalization_enabled: flow.6 != 0,
    })
    .await
}

#[derive(Deserialize)]
struct GoogleTokenResponse {
    id_token: Option<String>,
}

#[derive(Deserialize)]
struct GoogleClaims {
    sub: String,
    email: String,
    email_verified: bool,
    nonce: String,
    name: Option<String>,
}

async fn mark_google_flow_failed(state: &AppState, state_hash: &str, code: &str) {
    if let Err(error) = sqlx::query(
        "UPDATE google_oauth_flows
         SET status = 'failed', failure_code = ?, code_verifier = ''
         WHERE state_hash = ? AND status != 'completed'",
    )
    .bind(code)
    .bind(state_hash)
    .execute(&state.db)
    .await
    {
        tracing::error!(%error, "could not mark Google OAuth flow as failed");
    }
}

async fn delete_google_flow(state: &AppState, state_hash: &str) {
    if let Err(error) = sqlx::query("DELETE FROM google_oauth_flows WHERE state_hash = ?")
        .bind(state_hash)
        .execute(&state.db)
        .await
    {
        tracing::error!(%error, "could not delete completed Google OAuth flow");
    }
}

fn google_callback_success(desktop: bool) -> Response {
    if desktop {
        no_store(axum::response::Html(
            "<!doctype html><meta charset=\"utf-8\"><title>Sing AI</title>\
             <main style=\"font:16px Segoe UI,sans-serif;max-width:34rem;margin:12vh auto;padding:2rem\">\
             <h1>You're signed in</h1><p>Google sign-in is complete. You can close this tab and return to Sing AI.</p></main>",
        )
        .into_response())
    } else {
        no_store(StatusCode::OK.into_response())
    }
}

fn google_callback_error(
    state: &AppState,
    client_type: Option<&str>,
    intent: Option<&str>,
    code: &str,
) -> Response {
    if client_type != Some("desktop") {
        let error = percent_encoding::utf8_percent_encode(code, percent_encoding::NON_ALPHANUMERIC);
        let route = if intent == Some("signup") {
            "register"
        } else {
            "login"
        };
        return no_store(
            axum::response::Redirect::temporary(&format!(
                "{}/#/{route}?google_error={error}",
                state.config.app_base_url.trim_end_matches('/')
            ))
            .into_response(),
        );
    }
    let (status, heading, detail) = if code == "access_denied" {
        (
            StatusCode::BAD_REQUEST,
            "Sign-in cancelled",
            "Google sign-in was cancelled. Return to Sing AI to try again.",
        )
    } else {
        (
            StatusCode::BAD_REQUEST,
            "Sign-in could not be completed",
            google_failure_message(code),
        )
    };
    no_store((
        status,
        axum::response::Html(format!(
            "<!doctype html><meta charset=\"utf-8\"><title>Sing AI</title>\
             <main style=\"font:16px Segoe UI,sans-serif;max-width:34rem;margin:12vh auto;padding:2rem\">\
             <h1>{heading}</h1><p>{detail}</p></main>"
        )),
    )
        .into_response())
}

fn no_store(mut response: Response) -> Response {
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-store"),
    );
    response
}

fn google_failure_message(code: &str) -> &'static str {
    match code {
        "access_denied" => "Google sign-in was cancelled. Return to Sing AI to try again.",
        "conflict" | "google_account_exists" => "This Google email already has an account. Sign in instead; guest chats stay with the guest profile.",
        "not_found" | "google_account_not_found" => "No Sing AI account exists for this Google email. Create an account first.",
        "expired_flow" | "invalid_state" => "This Google sign-in attempt expired. Start again from Sing AI.",
        "google_exchange_failed" => "Google could not complete sign-in. Try again or use email.",
        "forbidden" => "This account cannot sign in to Sing AI.",
        _ => "Google sign-in could not be completed. Return to Sing AI and try again.",
    }
}

async fn google_poll(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<GooglePollReq>,
) -> Result<Response, crate::errors::ApiError> {
    let origin = headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok());
    if !is_desktop_origin(origin) {
        return Err(crate::errors::ApiError::forbidden(
            "Google sign-in polling is only available to the desktop app",
        ));
    }
    if body.flow_id.is_empty() || body.flow_id.len() > 512 || body.poll_secret.len() > 512 {
        return Err(crate::errors::ApiError::bad_request(
            "invalid Google sign-in flow",
        ));
    }
    let state_hash = tokens::hash_token(&body.flow_id);
    let poll_secret_hash = tokens::hash_token(&body.poll_secret);
    let row = sqlx::query_as::<_, (String, Option<i64>, Option<String>, i64)>(
        "SELECT status, result_user_id, failure_code, expires_at
         FROM google_oauth_flows
         WHERE state_hash = ? AND poll_secret_hash = ? AND client_type = 'desktop'",
    )
    .bind(&state_hash)
    .bind(&poll_secret_hash)
    .fetch_optional(&state.db)
    .await
    .map_err(|_| crate::errors::ApiError::internal())?
    .ok_or_else(|| {
        crate::errors::ApiError::new(
            StatusCode::GONE,
            "expired_flow",
            "Google sign-in flow expired. Start again from Sing AI.",
        )
    })?;
    if row.3 <= crate::auth::now_unix() {
        delete_google_flow(&state, &state_hash).await;
        return Err(crate::errors::ApiError::new(
            StatusCode::GONE,
            "expired_flow",
            "Google sign-in flow expired. Start again from Sing AI.",
        ));
    }
    if row.0 == "pending" || row.0 == "processing" {
        return Ok((
            StatusCode::ACCEPTED,
            Json(GooglePollResp {
                status: "pending",
                user: None,
                token: None,
            }),
        )
            .into_response());
    }
    if row.0 == "failed" {
        delete_google_flow(&state, &state_hash).await;
        return Err(crate::errors::ApiError::bad_request(
            google_failure_message(row.2.as_deref().unwrap_or("oauth_failed")),
        ));
    }
    let user_id = row.1.ok_or_else(crate::errors::ApiError::internal)?;
    let claimed = sqlx::query(
        "UPDATE google_oauth_flows SET status = 'processing'
         WHERE state_hash = ? AND poll_secret_hash = ? AND status = 'completed'",
    )
    .bind(&state_hash)
    .bind(&poll_secret_hash)
    .execute(&state.db)
    .await
    .map_err(|_| crate::errors::ApiError::internal())?;
    if claimed.rows_affected() != 1 {
        return Ok((
            StatusCode::ACCEPTED,
            Json(GooglePollResp {
                status: "pending",
                user: None,
                token: None,
            }),
        )
            .into_response());
    }

    let auth = AuthService::new(state.db.clone(), state.config.clone(), state.email.clone());
    let user = auth.user_for_session_by_id(user_id).await?;
    let token = match auth.create_session_token(user_id).await {
        Ok(token) => token,
        Err(error) => {
            if let Err(reset_error) = sqlx::query(
                "UPDATE google_oauth_flows SET status = 'completed'
                 WHERE state_hash = ? AND status = 'processing'",
            )
            .bind(&state_hash)
            .execute(&state.db)
            .await
            {
                tracing::error!(%reset_error, "could not restore Google OAuth flow after session error");
            }
            return Err(error);
        }
    };
    delete_google_flow(&state, &state_hash).await;
    let auth_response = AuthResponse::for_request(user.into(), Some(&token), origin);
    let response = Json(GooglePollResp {
        status: "complete",
        user: Some(auth_response.user),
        token: auth_response.token,
    })
    .into_response();
    let mut response = response;
    if let Ok(cookie) = session_cookie(&token, is_secure(&state)).parse() {
        response.headers_mut().insert(header::SET_COOKIE, cookie);
    }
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

async fn session(OptionalUser(user): OptionalUser) -> Response {
    no_store(match user {
        Some(user) => Json(AuthResponse {
            user: user.into(),
            token: None,
        })
        .into_response(),
        None => StatusCode::NO_CONTENT.into_response(),
    })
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
