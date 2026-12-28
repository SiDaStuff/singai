//! Authentication service — the domain logic behind the auth routes.
//!
//! This module intentionally contains **no** Axum code so it can be unit-tested
//! directly and reused by the CLI admin-bootstrap command. All authorization
//! decisions live here (or in the routes that enforce role checks), never in the
//! frontend.

use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use sqlx::SqlitePool;

use super::email::EmailSender;
use super::password;
use super::tokens;
use crate::config::Config;
use crate::errors::ApiError;

use time::OffsetDateTime;

/// Plain user row used across the service.
#[derive(Debug, Clone)]
pub struct User {
    pub id: i64,
    pub email: String,
    /// Unique handle used for login/mentions.
    pub username: String,
    /// Human display name, separate from `username` and not unique.
    pub name: String,
    pub role: String,
    pub status: String,
    pub email_verified_at: Option<i64>,
    /// When the account finished onboarding (terms + privacy + personality +
    /// personalization). `None` means onboarding is still required.
    pub onboarding_completed_at: Option<i64>,
    pub personality: String,
    pub personalization_enabled: bool,
    /// The account's preferred language (short tag, e.g. "en", "es", "ja").
    /// Injected into the system prompt so the model always answers in it.
    pub preferred_language: String,
    pub created_at: i64,
    pub updated_at: i64,
}

/// The columns every `User` query selects, in the order [`user_from_row`] expects.
/// Qualified with `u.` so a join (e.g. with `sessions`) can never make a column
/// ambiguous.
const USER_COLS: &str = "u.id, u.email, u.username, COALESCE(u.name, u.username), u.role, \
u.status, u.email_verified_at, u.onboarding_completed_at, u.personality, \
u.personalization_enabled, u.preferred_language, u.created_at, u.updated_at";

/// Row shape for [`USER_COLS`].
type UserRow = (
    i64,
    String,
    String,
    String,
    String,
    String,
    Option<i64>,
    Option<i64>,
    String,
    i64,
    String,
    i64,
    i64,
);

pub struct GoogleAuthRequest<'a> {
    pub subject: &'a str,
    pub email: &'a str,
    pub display_name: Option<&'a str>,
    pub guest_user_id: Option<i64>,
    pub intent: &'a str,
    pub terms_accepted: bool,
    pub personality: &'a str,
    pub personalization_enabled: bool,
}

fn user_from_row(r: UserRow) -> User {
    User {
        id: r.0,
        email: r.1,
        username: r.2,
        name: r.3,
        role: r.4,
        status: r.5,
        email_verified_at: r.6,
        onboarding_completed_at: r.7,
        personality: r.8,
        personalization_enabled: r.9 != 0,
        preferred_language: r.10,
        created_at: r.11,
        updated_at: r.12,
    }
}

/// Agent personalities an account may choose during onboarding.
pub const PERSONALITIES: &[&str] = &[
    "balanced",
    "concise",
    "friendly",
    "professional",
    "creative",
];

/// Validate a display name: 1–64 characters, trimmed. Unlike `username` it may
/// contain spaces and punctuation, since it is only ever displayed.
pub fn validate_name(name: &str) -> Result<String, ApiError> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(ApiError::unprocessable("name is required"));
    }
    if trimmed.chars().count() > 64 {
        return Err(ApiError::unprocessable(
            "name must be 64 characters or fewer",
        ));
    }
    Ok(trimmed.to_string())
}

/// Validate a personality choice against the allowlist.
pub fn validate_personality(personality: &str) -> Result<String, ApiError> {
    let p = personality.trim().to_lowercase();
    if !PERSONALITIES.contains(&p.as_str()) {
        return Err(ApiError::unprocessable(
            "personality must be one of: balanced, concise, friendly, professional, creative",
        ));
    }
    Ok(p)
}

/// Validate + normalize a preferred-language tag. Accepts a short BCP-47-ish tag
/// (letters, digits, `-`), e.g. "en", "es", "fr", "zh-Hans", "pt-BR". Rejects
/// anything else so a prompt-injection attempt can't ride in via this field.
pub fn validate_language(language: &str) -> Result<String, ApiError> {
    let l = language.trim();
    if l.is_empty() || l.len() > 20 {
        return Err(ApiError::unprocessable("invalid language tag"));
    }
    if !l
        .chars()
        .all(|c| c.is_ascii_alphabetic() || c == '-' || c.is_ascii_digit())
    {
        return Err(ApiError::unprocessable(
            "language must be a short tag like 'en', 'es', 'zh-Hans'",
        ));
    }
    Ok(l.to_string())
}

pub struct AuthService {
    db: SqlitePool,
    pub config: Arc<Config>,
    pub email: Arc<dyn EmailSender + Send + Sync>,
}

impl AuthService {
    pub fn new(
        db: SqlitePool,
        config: Arc<Config>,
        email: Arc<dyn EmailSender + Send + Sync>,
    ) -> Self {
        AuthService { db, config, email }
    }

    // ---------------------------------------------------------------------
    // Registration
    // ---------------------------------------------------------------------
    pub async fn register(
        &self,
        username: &str,
        email: &str,
        password: &str,
    ) -> Result<User, ApiError> {
        let username = validate_username(username)?;
        let email = normalize_email(email)?;
        if !password_valid(password) {
            return Err(ApiError::unprocessable(
                "password must be between 8 and 128 characters",
            ));
        }

        let password_hash = password::hash_async(password).await?;

        let now = now_unix();

        // Insert; enforce unique email. Use a transaction to also create the
        // default model access + limits in one atomic step.
        let mut tx = self.db.begin().await.map_err(|_| ApiError::internal())?;

        let role = "user";
        let status = "active";

        let row = sqlx::query(
            "INSERT INTO users (username, name, email, password_hash, role, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&username)
        .bind(&username)
        .bind(&email)
        .bind(&password_hash)
        .bind(role)
        .bind(status)
        .bind(now)
        .bind(now)
        .execute(&mut *tx)
        .await;

        let user_id = match row {
            Ok(r) => r.last_insert_rowid(),
            Err(sqlx::Error::Database(ref e)) if e.code().as_deref() == Some("2067") => {
                // SQLITE_CONSTRAINT_UNIQUE — the email or username is already taken.
                let message = e.message();
                if message.contains("username") {
                    return Err(ApiError::conflict("username already taken"));
                }
                return Err(ApiError::conflict(
                    "an account with that email already exists",
                ));
            }
            Err(_) => return Err(ApiError::internal()),
        };

        // Create default limits. Trial/daily request counts and the per-user
        // output cap are retired (-1 = unlimited); credit balances are the only
        // spend control.
        sqlx::query(
            "INSERT INTO user_limits
               (user_id, trial_request_limit, trial_requests_used, daily_request_limit,
                daily_requests_used, daily_window_date, max_output_tokens, max_concurrent_generations, unlimited)
             VALUES (?, -1, 0, -1, 0, ?, -1, ?, 0)",
        )
        .bind(user_id)
        .bind(now)
        .bind(self.config.trial.max_concurrent_generations)
        .execute(&mut *tx)
        .await
        .map_err(|_| ApiError::internal())?;

        // Grant default model access (the configured default model, with the
        // admin-tunable app_config override taking precedence).
        let default_model = self.default_model().await?;
        self.grant_default_model_access(&mut tx, user_id, &default_model)
            .await?;

        tx.commit().await.map_err(|_| ApiError::internal())?;

        // Apply the configured default weekly credit allowance to the new
        // account. Idempotent per period; a no-op when no default is configured.
        // A wallet failure must not fail registration (the account still exists
        // and an admin can initialize it later).
        if let Err(e) = crate::usage::wallet::initialize_new_account(&self.db, user_id, now).await {
            tracing::warn!(error = %e, user_id, "could not apply default credit allowance");
        }

        // Send verification immediately; the frontend lets the account keep
        // chatting and applies the grace period only to sensitive features.
        // Best-effort: email delivery must not roll back account creation.
        if let Err(e) = self.send_verification(user_id).await {
            tracing::warn!(error = %e, user_id, "could not send initial verification email");
        }

        let user = User {
            id: user_id,
            name: username.clone(),
            username,
            email,
            role: "user".into(),
            status: "active".into(),
            email_verified_at: None,
            onboarding_completed_at: None,
            personality: "balanced".into(),
            personalization_enabled: true,
            preferred_language: "en".into(),
            created_at: now,
            updated_at: now,
        };
        Ok(user)
    }

    async fn promote_guest_limits(&self, user_id: i64) -> Result<(), ApiError> {
        let mut tx = self.db.begin().await.map_err(|_| ApiError::internal())?;
        sqlx::query("UPDATE user_limits SET max_concurrent_generations = ?
            WHERE user_id = ? AND max_concurrent_generations = 1 AND unlimited = 0
            AND NOT EXISTS (SELECT 1 FROM admin_audit_logs a WHERE a.target_user_id = user_limits.user_id
              AND a.action = 'user.limits_updated')")
            .bind(self.config.trial.max_concurrent_generations)
            .bind(user_id).execute(&mut *tx).await.map_err(|_| ApiError::internal())?;
        sqlx::query(
            "DELETE FROM credit_allowances WHERE user_id = ? AND weekly_amount = 0 AND enabled = 0",
        )
        .bind(user_id)
        .execute(&mut *tx)
        .await
        .map_err(|_| ApiError::internal())?;
        tx.commit().await.map_err(|_| ApiError::internal())
    }

    /// Create a server-side guest identity for rate-limited, account-free chat.
    /// Conversation content is never written to the backend for this identity.
    pub async fn create_guest(&self, personality: &str) -> Result<(User, String), ApiError> {
        let personality = validate_personality(personality)?;
        let guest_id = uuid::Uuid::new_v4().simple().to_string();
        let username = format!("guest-{}", &guest_id[..16]);
        let email = format!("guest+{guest_id}@guest.singai.invalid");
        let password_hash = password::hash_async(&tokens::generate_token()).await?;
        let now = now_unix();
        let mut tx = self.db.begin().await.map_err(|_| ApiError::internal())?;

        let row = sqlx::query(
            "INSERT INTO users (username, name, email, password_hash, role, status, personality, created_at, updated_at)
             VALUES (?, 'Guest', ?, ?, 'guest', 'active', ?, ?, ?)",
        )
        .bind(&username)
        .bind(&email)
        .bind(&password_hash)
        .bind(&personality)
        .bind(now)
        .bind(now)
        .execute(&mut *tx)
        .await
        .map_err(|_| ApiError::internal())?;
        let user_id = row.last_insert_rowid();

        sqlx::query(
            "INSERT INTO user_limits
               (user_id, trial_request_limit, trial_requests_used, daily_request_limit,
                daily_requests_used, daily_window_date, max_output_tokens, max_concurrent_generations, unlimited)
             VALUES (?, -1, 0, -1, 0, ?, 2048, 1, 0)",
        )
        .bind(user_id)
        .bind(now)
        .execute(&mut *tx)
        .await
        .map_err(|_| ApiError::internal())?;

        let default_model = self.default_model().await?;
        self.grant_default_model_access(&mut tx, user_id, &default_model)
            .await?;
        tx.commit().await.map_err(|_| ApiError::internal())?;

        crate::usage::wallet::initialize_guest_account(&self.db, user_id)
            .await
            .map_err(|_| ApiError::internal())?;

        let token = self.create_session(user_id).await?.raw;
        let user = self.user_by_id(user_id).await?;
        Ok((user, token))
    }

    /// Convert a guest identity in place so its local browser data keeps the
    /// same owner id when the user chooses to create an account.
    pub async fn claim_guest(
        &self,
        user_id: i64,
        email: &str,
        password: &str,
    ) -> Result<User, ApiError> {
        let email = normalize_email(email)?;
        if !password_valid(password) {
            return Err(ApiError::unprocessable(
                "password must be between 8 and 128 characters",
            ));
        }
        let current = self.user_by_id(user_id).await?;
        if current.role != "guest" {
            return Err(ApiError::conflict(
                "this guest session has already been claimed",
            ));
        }

        let prefix = email.split('@').next().unwrap_or_default().trim();
        let display_name = if prefix.is_empty() {
            "Sing user".to_string()
        } else {
            prefix.chars().take(64).collect()
        };
        let username = current.username;
        let password_hash = password::hash_async(password).await?;
        let now = now_unix();
        let result = sqlx::query(
            "UPDATE users
             SET username = ?, name = ?, email = ?, password_hash = ?, role = 'user',
                 email_verified_at = NULL, created_at = ?, updated_at = ?
             WHERE id = ? AND role = 'guest'",
        )
        .bind(username)
        .bind(&display_name)
        .bind(&email)
        .bind(password_hash)
        .bind(now)
        .bind(now)
        .bind(user_id)
        .execute(&self.db)
        .await;

        match result {
            Ok(result) if result.rows_affected() == 1 => {}
            Ok(_) => {
                return Err(ApiError::conflict(
                    "this guest session has already been claimed",
                ))
            }
            Err(sqlx::Error::Database(ref e)) if e.code().as_deref() == Some("2067") => {
                return Err(ApiError::conflict(
                    "an account with that email already exists",
                ))
            }
            Err(_) => return Err(ApiError::internal()),
        }

        self.promote_guest_limits(user_id).await?;
        if let Err(e) = self.send_verification(user_id).await {
            tracing::warn!(error = %e, user_id, "could not send initial verification email");
        }
        self.user_by_id(user_id).await
    }

    /// Resolve the default model granted to new accounts: app_config override if
    /// present, else the configured env default.
    async fn default_model(&self) -> Result<String, ApiError> {
        let override_val: Option<String> =
            sqlx::query_scalar("SELECT value FROM app_config WHERE key = 'default_model'")
                .fetch_optional(&self.db)
                .await
                .map_err(|_| ApiError::internal())?;
        Ok(override_val.unwrap_or_else(|| self.config.trial.default_model.clone()))
    }

    /// Grant only the configured default model. Auto routing has its own
    /// administrator-controlled allowlist and does not require user grants.
    async fn grant_default_model_access(
        &self,
        tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
        user_id: i64,
        model_id_str: &str,
    ) -> Result<(), ApiError> {
        let Some((provider, identifier)) = model_id_str.split_once('/') else {
            return Err(ApiError::bad_request(
                "default model must be provider/model",
            ));
        };
        sqlx::query(
            "INSERT OR IGNORE INTO user_model_access (user_id, model_id)
             SELECT ?, m.id FROM models m WHERE m.enabled = 1 AND m.provider = ? AND m.model_identifier = ?",
        )
        .bind(user_id)
        .bind(provider)
        .bind(identifier)
        .execute(&mut **tx)
        .await
        .map_err(|_| ApiError::internal())?;
        Ok(())
    }

    // ---------------------------------------------------------------------
    // Login / sessions
    // ---------------------------------------------------------------------
    pub async fn login(&self, email: &str, password: &str) -> Result<(String, i64), ApiError> {
        let email = normalize_email(email)?;
        let user = self.user_by_email(&email).await?;

        // Verify the password BEFORE revealing account state: checking suspension
        // first would let an unauthenticated caller distinguish "suspended
        // (exists)" from "unknown email" without knowing the password.
        let stored_hash = self.password_hash_for(user.id).await?;
        if !password::verify_async(password, stored_hash).await? {
            return Err(ApiError::unauthorized("invalid email or password"));
        }

        if user.status == "suspended" {
            return Err(ApiError::forbidden("account is suspended"));
        }

        // Rotate to a new user_limits row & update last-activity implicitly via session.
        let session = self.create_session(user.id).await?;
        Ok((session.raw, user.id))
    }

    /// Authenticate a verified Google identity. Signup claims the current guest
    /// in place when present, preserving the local browser-data owner id.
    pub async fn authenticate_google(
        &self,
        request: GoogleAuthRequest<'_>,
    ) -> Result<User, ApiError> {
        let GoogleAuthRequest {
            subject,
            email,
            display_name,
            guest_user_id,
            intent,
            terms_accepted,
            personality,
            personalization_enabled,
        } = request;
        if intent != "signup" && intent != "login" {
            return Err(ApiError::bad_request("invalid Google sign-in intent"));
        }
        if intent == "signup" && !terms_accepted {
            return Err(ApiError::bad_request(
                "accept the Terms of Service and Privacy Policy to create an account",
            ));
        }
        let personality = validate_personality(personality)?;
        let email = normalize_email(email)?;
        if email.len() > 254 || subject.is_empty() || subject.len() > 255 {
            return Err(ApiError::bad_request("invalid Google account details"));
        }
        let prefix = email.split('@').next().unwrap_or("Sing user");
        let name = display_name
            .filter(|value| !value.trim().is_empty())
            .unwrap_or(prefix)
            .chars()
            .take(64)
            .collect::<String>();
        let name = validate_name(&name)?;
        let now = now_unix();

        let linked_user_id =
            sqlx::query_scalar::<_, i64>("SELECT id FROM users WHERE google_subject = ?")
                .bind(subject)
                .fetch_optional(&self.db)
                .await
                .map_err(|_| ApiError::internal())?;

        if let Some(user_id) = linked_user_id {
            if guest_user_id.is_some_and(|guest_id| guest_id != user_id) {
                return Err(ApiError::new(axum::http::StatusCode::CONFLICT, "google_account_exists",
                    "This Google account already has a Sing AI account. Sign in instead; guest chats stay with this guest profile."));
            }
            let user = self.user_by_id(user_id).await?;
            if user.status == "suspended" {
                return Err(ApiError::forbidden("account is suspended"));
            }
            if intent == "signup" {
                self.complete_onboarding(user_id, &personality, personalization_enabled)
                    .await?;
            }
            return self.user_by_id(user_id).await;
        }

        if let Some(guest_id) = guest_user_id {
            let guest = self.user_by_id(guest_id).await?;
            if guest.role != "guest" {
                return Err(ApiError::conflict(
                    "this session is not an unclaimed guest account",
                ));
            }
            let existing_email =
                sqlx::query_scalar::<_, i64>("SELECT id FROM users WHERE lower(email) = lower(?)")
                    .bind(&email)
                    .fetch_optional(&self.db)
                    .await
                    .map_err(|_| ApiError::internal())?;
            if existing_email.is_some() {
                return Err(ApiError::new(axum::http::StatusCode::CONFLICT, "google_account_exists",
                    "An account with this Google email already exists. Sign in instead; guest chats stay with this guest profile."));
            }

            let password_hash = password::hash_async(&tokens::generate_token()).await?;
            let result = sqlx::query(
                "UPDATE users
                 SET name = ?, email = ?, password_hash = ?, google_subject = ?,
                     role = 'user', email_verified_at = ?, terms_accepted_at = ?,
                     privacy_accepted_at = ?, onboarding_completed_at = ?,
                     personality = ?, personalization_enabled = ?, created_at = ?,
                     updated_at = ?
                 WHERE id = ? AND role = 'guest'",
            )
            .bind(&name)
            .bind(&email)
            .bind(password_hash)
            .bind(subject)
            .bind(now)
            .bind(now)
            .bind(now)
            .bind(now)
            .bind(&personality)
            .bind(personalization_enabled as i64)
            .bind(now)
            .bind(now)
            .bind(guest_id)
            .execute(&self.db)
            .await
            .map_err(|error| match error {
                sqlx::Error::Database(ref database_error)
                    if database_error.code().as_deref() == Some("2067") =>
                {
                    ApiError::conflict(
                        "this Google email or account is already connected to another user",
                    )
                }
                _ => ApiError::internal(),
            })?;
            if result.rows_affected() != 1 {
                return Err(ApiError::conflict(
                    "this guest session has already been claimed",
                ));
            }
            self.promote_guest_limits(guest_id).await?;
            return self.user_by_id(guest_id).await;
        }

        let existing_user_id =
            sqlx::query_scalar::<_, i64>("SELECT id FROM users WHERE lower(email) = lower(?)")
                .bind(&email)
                .fetch_optional(&self.db)
                .await
                .map_err(|_| ApiError::internal())?;

        if let Some(user_id) = existing_user_id {
            let user = self.user_by_id(user_id).await?;
            if user.status == "suspended" {
                return Err(ApiError::forbidden("account is suspended"));
            }
            let result = sqlx::query(
                "UPDATE users
                 SET google_subject = ?, email_verified_at = COALESCE(email_verified_at, ?),
                     updated_at = ?
                 WHERE id = ? AND (google_subject IS NULL OR google_subject = ?)",
            )
            .bind(subject)
            .bind(now)
            .bind(now)
            .bind(user_id)
            .bind(subject)
            .execute(&self.db)
            .await
            .map_err(|error| match error {
                sqlx::Error::Database(ref database_error)
                    if database_error.code().as_deref() == Some("2067") =>
                {
                    ApiError::conflict(
                        "this Google account is already connected to another Sing AI account",
                    )
                }
                _ => ApiError::internal(),
            })?;
            if result.rows_affected() != 1 {
                return Err(ApiError::conflict(
                    "this email is connected to a different Google account",
                ));
            }
            if intent == "signup" {
                self.complete_onboarding(user_id, &personality, personalization_enabled)
                    .await?;
            }
            return self.user_by_id(user_id).await;
        }

        if intent == "login" {
            return Err(ApiError::new(
                axum::http::StatusCode::NOT_FOUND,
                "google_account_not_found",
                "No Sing AI account exists for this Google email. Create an account first.",
            ));
        }

        let username = format!(
            "google-{}",
            &uuid::Uuid::new_v4().simple().to_string()[..16]
        );
        let password_hash = password::hash_async(&tokens::generate_token()).await?;
        let mut tx = self.db.begin().await.map_err(|_| ApiError::internal())?;
        let row = sqlx::query(
            "INSERT INTO users
             (username, name, email, password_hash, role, status, email_verified_at,
              google_subject, personality, personalization_enabled, onboarding_completed_at,
              terms_accepted_at, privacy_accepted_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'user', 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&username)
        .bind(&name)
        .bind(&email)
        .bind(password_hash)
        .bind(now)
        .bind(subject)
        .bind(&personality)
        .bind(personalization_enabled as i64)
        .bind(now)
        .bind(now)
        .bind(now)
        .bind(now)
        .bind(now)
        .bind(now)
        .execute(&mut *tx)
        .await;
        let user_id = match row {
            Ok(result) => result.last_insert_rowid(),
            Err(sqlx::Error::Database(ref error)) if error.code().as_deref() == Some("2067") => {
                return Err(ApiError::conflict(
                    "an account with this Google email already exists",
                ));
            }
            Err(_) => return Err(ApiError::internal()),
        };
        sqlx::query(
            "INSERT INTO user_limits
             (user_id, trial_request_limit, trial_requests_used, daily_request_limit,
              daily_requests_used, daily_window_date, max_output_tokens,
              max_concurrent_generations, unlimited)
             VALUES (?, -1, 0, -1, 0, ?, -1, ?, 0)",
        )
        .bind(user_id)
        .bind(now)
        .bind(self.config.trial.max_concurrent_generations)
        .execute(&mut *tx)
        .await
        .map_err(|_| ApiError::internal())?;
        let default_model = self.default_model().await?;
        self.grant_default_model_access(&mut tx, user_id, &default_model)
            .await?;
        tx.commit().await.map_err(|_| ApiError::internal())?;

        if let Err(error) =
            crate::usage::wallet::initialize_new_account(&self.db, user_id, now).await
        {
            tracing::warn!(%error, user_id, "could not initialize Google account allowance");
        }
        self.user_by_id(user_id).await
    }

    /// Create a session for an identity authenticated by an external provider.
    pub async fn create_session_token(&self, user_id: i64) -> Result<String, ApiError> {
        Ok(self.create_session(user_id).await?.raw)
    }

    /// Create a new session for a user; returns the raw token to give the client.
    async fn create_session(&self, user_id: i64) -> Result<SessionRaw, ApiError> {
        let raw = tokens::generate_token();
        let hash = tokens::hash_token(&raw);
        let now = now_unix();
        let expires = now + self.config.session_ttl.whole_seconds();

        sqlx::query("INSERT INTO sessions (user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?)")
            .bind(user_id)
            .bind(&hash)
            .bind(expires)
            .bind(now)
            .execute(&self.db)
            .await
            .map_err(|_| ApiError::internal())?;

        Ok(SessionRaw {
            raw,
            expires_at: expires,
        })
    }

    pub async fn logout(&self, token: &str) -> Result<(), ApiError> {
        let hash = tokens::hash_token(token);
        sqlx::query("DELETE FROM sessions WHERE token_hash = ?")
            .bind(&hash)
            .execute(&self.db)
            .await
            .map_err(|_| ApiError::internal())?;
        Ok(())
    }

    /// Update a user's username, enforcing validation and uniqueness. Returns
    /// `Err(Conflict)` if another user already holds the requested username.
    pub async fn update_username(&self, user_id: i64, username: &str) -> Result<(), ApiError> {
        let username = validate_username(username)?;
        let result = sqlx::query("UPDATE users SET username = ?, updated_at = ? WHERE id = ?")
            .bind(&username)
            .bind(now_unix())
            .bind(user_id)
            .execute(&self.db)
            .await;
        match result {
            Ok(_) => Ok(()),
            Err(sqlx::Error::Database(ref e)) if e.code().as_deref() == Some("2067") => {
                Err(ApiError::conflict("username already taken"))
            }
            Err(_) => Err(ApiError::internal()),
        }
    }

    /// Update the human display name (separate from the unique username).
    pub async fn update_name(&self, user_id: i64, name: &str) -> Result<(), ApiError> {
        let name = validate_name(name)?;
        sqlx::query("UPDATE users SET name = ?, updated_at = ? WHERE id = ?")
            .bind(&name)
            .bind(now_unix())
            .bind(user_id)
            .execute(&self.db)
            .await
            .map_err(|_| ApiError::internal())?;
        Ok(())
    }

    /// Update the agent personality, personalization preference, and preferred
    /// language.
    pub async fn update_preferences(
        &self,
        user_id: i64,
        personality: Option<&str>,
        personalization_enabled: Option<bool>,
        preferred_language: Option<&str>,
    ) -> Result<(), ApiError> {
        let personality = match personality {
            Some(p) => Some(validate_personality(p)?),
            None => None,
        };
        let preferred_language = match preferred_language {
            Some(l) => Some(validate_language(l)?),
            None => None,
        };
        sqlx::query(
            "UPDATE users
             SET personality = COALESCE(?, personality),
                 personalization_enabled = COALESCE(?, personalization_enabled),
                 preferred_language = COALESCE(?, preferred_language),
                 updated_at = ?
             WHERE id = ?",
        )
        .bind(personality)
        .bind(personalization_enabled.map(|v| v as i64))
        .bind(preferred_language)
        .bind(now_unix())
        .bind(user_id)
        .execute(&self.db)
        .await
        .map_err(|_| ApiError::internal())?;
        Ok(())
    }

    /// Complete onboarding: record the terms/privacy acceptance, the chosen
    /// personality and personalization preference, and mark the account onboarded.
    /// Idempotent — re-running only refreshes the stored preferences.
    pub async fn complete_onboarding(
        &self,
        user_id: i64,
        personality: &str,
        personalization_enabled: bool,
    ) -> Result<(), ApiError> {
        let personality = validate_personality(personality)?;
        let now = now_unix();
        sqlx::query(
            "UPDATE users
             SET terms_accepted_at = COALESCE(terms_accepted_at, ?),
                 privacy_accepted_at = COALESCE(privacy_accepted_at, ?),
                 personality = ?,
                 personalization_enabled = ?,
                 onboarding_completed_at = COALESCE(onboarding_completed_at, ?),
                 updated_at = ?
             WHERE id = ?",
        )
        .bind(now)
        .bind(now)
        .bind(&personality)
        .bind(personalization_enabled as i64)
        .bind(now)
        .bind(now)
        .bind(user_id)
        .execute(&self.db)
        .await
        .map_err(|_| ApiError::internal())?;
        Ok(())
    }

    /// Look up a user by a raw session token; returns `Err(Unauthorized)` if the
    /// token is invalid, expired, or the user is suspended.
    pub async fn user_for_session(&self, token: &str) -> Result<User, ApiError> {
        let hash = tokens::hash_token(token);
        let now = now_unix();
        let row = sqlx::query_as::<_, UserRow>(&format!(
            "SELECT {USER_COLS} FROM users u
             JOIN sessions s ON s.user_id = u.id
             WHERE s.token_hash = ? AND s.expires_at > ?"
        ))
        .bind(&hash)
        .bind(now)
        .fetch_optional(&self.db)
        .await
        .map_err(|_| ApiError::internal())?
        .ok_or_else(|| ApiError::unauthorized("session is invalid or expired"))?;

        let user = user_from_row(row);
        if user.status == "suspended" {
            return Err(ApiError::forbidden("account is suspended"));
        }
        Ok(user)
    }

    // ---------------------------------------------------------------------
    // Email verification (development flow)
    // ---------------------------------------------------------------------
    pub async fn send_verification(&self, user_id: i64) -> Result<(), ApiError> {
        let user = self.user_by_id(user_id).await?;
        let raw = tokens::generate_token();
        let hash = tokens::hash_token(&raw);
        let expires = now_unix() + 24 * 3600;

        sqlx::query("INSERT INTO email_verifications (user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?)")
            .bind(user_id)
            .bind(&hash)
            .bind(expires)
            .bind(now_unix())
            .execute(&self.db)
            .await
            .map_err(|_| ApiError::internal())?;

        // Keep one-time credentials out of requests to the static host and its logs.
        let link = format!(
            "{}/verify-email#token={}",
            self.config.app_base_url.trim_end_matches('/'),
            raw
        );
        self.email
            .send(super::email::OutgoingEmail {
                to: user.email,
                subject: "Verify your Sing AI account".into(),
                text_body: format!(
                    "Welcome to Sing AI!\n\n\
                     Verify your email address to start using chat and agent features:\n\n\
                     {link}\n\n\
                     This link expires in 24 hours. If you didn't create a Sing AI account, \
                     you can safely ignore this email.\n\n\
                     — Sing AI"
                ),
                html_body: email_html(
                    "Verify your email",
                    "You're almost in. Click the button below to confirm your email address \
                     and unlock chat and agent features.",
                    &link,
                    "Verify email address",
                    "This link expires in 24 hours. If you didn't create a Sing AI account, \
                     you can safely ignore this email.",
                ),
            })
            .await
            .map_err(|_| ApiError::internal())?;
        Ok(())
    }

    /// Verify a user's email with a raw (already-hashed-for-lookup?) token.
    ///
    /// The token here is the raw one, which we hash for lookup.
    pub async fn verify_email(&self, raw: &str) -> Result<(), ApiError> {
        let hash = tokens::hash_token(raw);
        let now = now_unix();
        let row = sqlx::query_as::<_, (i64,)>(
            // user_id
            "SELECT user_id FROM email_verifications WHERE token_hash = ? AND expires_at > ?",
        )
        .bind(&hash)
        .bind(now)
        .fetch_optional(&self.db)
        .await
        .map_err(|_| ApiError::internal())?
        .ok_or_else(|| ApiError::bad_request("invalid or expired verification token"))?;

        let (user_id,) = row;
        sqlx::query("UPDATE users SET email_verified_at = ?, updated_at = ? WHERE id = ?")
            .bind(now)
            .bind(now)
            .bind(user_id)
            .execute(&self.db)
            .await
            .map_err(|_| ApiError::internal())?;

        // Invalidate all verification tokens for this user.
        sqlx::query("DELETE FROM email_verifications WHERE user_id = ?")
            .bind(user_id)
            .execute(&self.db)
            .await
            .map_err(|_| ApiError::internal())?;

        Ok(())
    }

    // ---------------------------------------------------------------------
    // Password reset
    // ---------------------------------------------------------------------
    pub async fn request_password_reset(&self, email: &str) -> Result<(), ApiError> {
        let user = self.user_by_email(&normalize_email(email)?).await;
        let user = match user {
            Ok(u) => u,
            Err(_) => {
                // Delay uniformly is not implemented here; but we must not reveal
                // whether the address exists. We'll still return Ok.
                return Ok(());
            }
        };
        let raw = tokens::generate_token();
        let hash = tokens::hash_token(&raw);
        let expires = now_unix() + 3600;

        // Supersede any earlier unused reset tokens for this user so a previously
        // emailed link cannot still reset the password, and the table cannot grow
        // without bound across repeated requests.
        sqlx::query("DELETE FROM password_resets WHERE user_id = ? AND used_at IS NULL")
            .bind(user.id)
            .execute(&self.db)
            .await
            .map_err(|_| ApiError::internal())?;

        sqlx::query("INSERT INTO password_resets (user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?)")
            .bind(user.id)
            .bind(&hash)
            .bind(expires)
            .bind(now_unix())
            .execute(&self.db)
            .await
            .map_err(|_| ApiError::internal())?;

        let link = format!(
            "{}/reset-password#token={}",
            self.config.app_base_url.trim_end_matches('/'),
            raw
        );
        self.email
            .send(super::email::OutgoingEmail {
                to: user.email,
                subject: "Reset your Sing AI password".into(),
                text_body: format!(
                    "We received a request to reset the password for your Sing AI account.\n\n\
                     Reset your password:\n\n\
                     {link}\n\n\
                     This link expires in 1 hour. If you didn't request a password reset, \
                     you can safely ignore this email — your password won't change.\n\n\
                     — Sing AI"
                ),
                html_body: email_html(
                    "Reset your password",
                    "We received a request to reset the password for your Sing AI account.",
                    &link,
                    "Reset password",
                    "This link expires in 1 hour. If you didn't request a password reset, \
                     you can safely ignore this email — your password won't change.",
                ),
            })
            .await
            .map_err(|_| ApiError::internal())?;

        Ok(())
    }

    /// Reset a password given a raw reset token; returns Ok if the token was
    /// valid and consumed.
    pub async fn reset_password(&self, raw: &str, new_password: &str) -> Result<(), ApiError> {
        if !password_valid(new_password) {
            return Err(ApiError::unprocessable("invalid new password"));
        }
        let hash = tokens::hash_token(raw);
        let now = now_unix();

        let row = sqlx::query_as::<_, (i64,)>(
            "SELECT user_id FROM password_resets WHERE token_hash = ? AND expires_at > ? AND used_at IS NULL",
        )
        .bind(&hash)
        .bind(now)
        .fetch_optional(&self.db)
        .await
        .map_err(|_| ApiError::internal())?
        .ok_or_else(|| ApiError::bad_request("invalid or expired reset token"))?;

        let (user_id,) = row;
        let new_hash = password::hash_async(new_password).await?;

        let mut tx = self.db.begin().await.map_err(|_| ApiError::internal())?;
        sqlx::query("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?")
            .bind(&new_hash)
            .bind(now)
            .bind(user_id)
            .execute(&mut *tx)
            .await
            .map_err(|_| ApiError::internal())?;

        // Mark the token used and revoke all existing sessions.
        sqlx::query("UPDATE password_resets SET used_at = ? WHERE token_hash = ?")
            .bind(now)
            .bind(&hash)
            .execute(&mut *tx)
            .await
            .map_err(|_| ApiError::internal())?;
        sqlx::query("DELETE FROM sessions WHERE user_id = ?")
            .bind(user_id)
            .execute(&mut *tx)
            .await
            .map_err(|_| ApiError::internal())?;

        tx.commit().await.map_err(|_| ApiError::internal())?;
        Ok(())
    }

    // ---------------------------------------------------------------------
    // Helpers
    // ---------------------------------------------------------------------
    async fn user_by_email(&self, email: &str) -> Result<User, ApiError> {
        let row = sqlx::query_as::<_, UserRow>(&format!(
            "SELECT {USER_COLS} FROM users u WHERE lower(u.email) = lower(?)"
        ))
        .bind(email)
        .fetch_optional(&self.db)
        .await
        .map_err(|_| ApiError::internal())?
        .ok_or_else(|| ApiError::unauthorized("invalid credentials"))?;

        Ok(user_from_row(row))
    }

    async fn user_by_id(&self, user_id: i64) -> Result<User, ApiError> {
        let row = sqlx::query_as::<_, UserRow>(&format!(
            "SELECT {USER_COLS} FROM users u WHERE u.id = ?"
        ))
        .bind(user_id)
        .fetch_optional(&self.db)
        .await
        .map_err(|_| ApiError::internal())?
        .ok_or_else(|| ApiError::not_found("user"))?;

        Ok(user_from_row(row))
    }

    /// Fetch a user by id (public: used by auth routes to list a session's user).
    pub async fn user_for_session_by_id(&self, user_id: i64) -> Result<User, ApiError> {
        self.user_by_id(user_id).await
    }

    /// Fetch a user by email; returns a bare error (for resend flows) without
    /// leaking existence — callers treat any error as "OK" to avoid enumeration.
    pub async fn user_by_email_request(&self, email: &str) -> Result<User, ApiError> {
        match self.user_by_email(email).await {
            Ok(u) => Ok(u),
            Err(_) => {
                // Return a sentinel error the caller converts to a no-op.
                Err(ApiError::not_found(
                    "no account with that email; nothing sent",
                ))
            }
        }
    }

    async fn password_hash_for(&self, user_id: i64) -> Result<String, ApiError> {
        sqlx::query_scalar::<_, String>("SELECT password_hash FROM users WHERE id = ?")
            .bind(user_id)
            .fetch_optional(&self.db)
            .await
            .map_err(|_| ApiError::internal())?
            .ok_or_else(|| ApiError::unauthorized("invalid credentials"))
    }

    /// A crate-internal wrapper carrying both the raw token and its expiry.
    /// Used only to hand the raw token to the response layer.
    pub fn session_ttl_seconds(&self) -> i64 {
        self.config.session_ttl.whole_seconds()
    }
}

/// Remove abandoned anonymous identities after their session window has ended.
/// Guest chat content lives in the browser, so deleting the server identity
/// releases its wallet, limits, sessions, and rate-limit rows via FK cascades.
/// Claimed guests have role `user` and are never eligible for this cleanup.
pub async fn cleanup_expired_guests(
    db: &sqlx::SqlitePool,
    now: i64,
    retention_seconds: i64,
) -> Result<u64, sqlx::Error> {
    let cutoff = now.saturating_sub(retention_seconds.max(86_400));
    let result = sqlx::query(
        "DELETE FROM users
         WHERE role = 'guest' AND created_at < ?
           AND NOT EXISTS (
               SELECT 1 FROM sessions s
               WHERE s.user_id = users.id AND s.expires_at > ?
           )",
    )
    .bind(cutoff)
    .bind(now)
    .execute(db)
    .await?;
    Ok(result.rows_affected())
}

/// Internal carrier for a newly created session.
pub struct SessionRaw {
    pub raw: String,
    pub expires_at: i64,
}

pub fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub fn now_datetime() -> OffsetDateTime {
    OffsetDateTime::now_utc()
}

fn normalize_email(email: &str) -> Result<String, ApiError> {
    let trimmed = email.trim().to_lowercase();
    let (local, domain) = trimmed.split_once('@').unwrap_or_default();
    if local.is_empty()
        || domain.is_empty()
        || domain.contains('@')
        || trimmed.len() > 254
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
        || domain.starts_with('.')
        || domain.ends_with('.')
        || domain.contains("..")
    {
        return Err(ApiError::unprocessable("a valid email address is required"));
    }
    Ok(trimmed)
}

/// Validate and normalize a username: 1–32 characters, allowing letters, digits,
/// underscore, hyphen, and dot. Leading/trailing whitespace is trimmed.
fn validate_username(username: &str) -> Result<String, ApiError> {
    let trimmed = username.trim();
    if trimmed.is_empty() {
        return Err(ApiError::unprocessable("username is required"));
    }
    if trimmed.len() > 32 {
        return Err(ApiError::unprocessable(
            "username must be 32 characters or fewer",
        ));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_alphanumeric() || matches!(c, '_' | '-' | '.'))
    {
        return Err(ApiError::unprocessable(
            "username may only contain letters, numbers, underscores, hyphens, and dots",
        ));
    }
    Ok(trimmed.to_string())
}

fn password_valid(password: &str) -> bool {
    password::valid_password_length(password.chars().count())
}

/// Build a simple, well-structured HTML email body. All styling is inline so
/// it renders correctly across email clients (Gmail, Outlook, Apple Mail, etc.).
/// Accepts a title, a short body paragraph, a CTA link + label, and an optional
/// footer note (expires notice / ignore note).
fn email_html(
    title: &str,
    body: &str,
    cta_url: &str,
    cta_label: &str,
    footer_note: &str,
) -> String {
    format!(
        r#"<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>{title}</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f4f4f5;padding:40px 16px;">
    <tr>
      <td align="center">
        <table width="100%" style="max-width:520px;background-color:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,0.08);" cellpadding="0" cellspacing="0" border="0">
          <!-- Header -->
          <tr>
            <td style="background-color:#6366f1;padding:28px 36px;">
              <p style="margin:0;font-size:20px;font-weight:700;color:#ffffff;letter-spacing:-0.3px;">Sing AI</p>
              <p style="margin:4px 0 0;font-size:12px;color:rgba(255,255,255,0.7);">by Sing Developments</p>
            </td>
          </tr>
          <!-- Body -->
          <tr>
            <td style="padding:36px 36px 28px;">
              <h1 style="margin:0 0 12px;font-size:22px;font-weight:700;color:#111827;letter-spacing:-0.3px;">{title}</h1>
              <p style="margin:0 0 28px;font-size:15px;line-height:1.6;color:#4b5563;">{body}</p>
              <!-- CTA button -->
              <table cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td style="border-radius:8px;background-color:#6366f1;">
                    <a href="{cta_url}" target="_blank" style="display:inline-block;padding:13px 28px;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:8px;">{cta_label}</a>
                  </td>
                </tr>
              </table>
              <!-- Fallback link -->
              <p style="margin:20px 0 0;font-size:12px;color:#9ca3af;">
                Button not working? Copy and paste this link into your browser:<br />
                <a href="{cta_url}" style="color:#6366f1;word-break:break-all;">{cta_url}</a>
              </p>
            </td>
          </tr>
          <!-- Footer -->
          <tr>
            <td style="padding:0 36px 32px;">
              <hr style="border:none;border-top:1px solid #f3f4f6;margin:0 0 20px;" />
              <p style="margin:0;font-size:12px;line-height:1.6;color:#9ca3af;">{footer_note}</p>
            </td>
          </tr>
        </table>
        <!-- Brand footer -->
        <p style="margin:20px 0 0;font-size:11px;color:#9ca3af;">Sing AI &mdash; ai.singdevelopments.com</p>
      </td>
    </tr>
  </table>
</body>
</html>"#,
        title = html_escape(title),
        body = html_escape(body),
        cta_url = html_escape(cta_url),
        cta_label = html_escape(cta_label),
        footer_note = html_escape(footer_note),
    )
}

/// Escape HTML special characters to prevent injection in email bodies.
fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_lowercases() {
        assert_eq!(normalize_email("Foo@Bar.COM ").unwrap(), "foo@bar.com");
        assert!(normalize_email("").is_err());
        assert!(normalize_email("no-at").is_err());
    }

    #[test]
    fn username_validation() {
        assert_eq!(validate_username(" alice ").unwrap(), "alice");
        assert_eq!(validate_username("Alice_2-x.y").unwrap(), "Alice_2-x.y");
        assert!(validate_username("").is_err());
        assert!(validate_username("   ").is_err());
        assert!(validate_username(&"a".repeat(33)).is_err());
        assert!(validate_username("has space").is_err());
        assert!(validate_username("has!symbol").is_err());
    }
}
