//! Password hashing with Argon2id and verification.

use argon2::password_hash::{rand_core::OsRng, SaltString};
use argon2::{Argon2, PasswordHash, PasswordHasher, PasswordVerifier};

/// Hash a password with Argon2id (default params, salt generated from the OS RNG).
pub fn hash_password(password: &str) -> anyhow::Result<String> {
    if !valid_password_length(password.chars().count()) {
        anyhow::bail!("password must be between 8 and 128 characters");
    }
    let salt = SaltString::generate(&mut OsRng);
    let argon2 = Argon2::default();
    let hash = argon2
        .hash_password(password.as_bytes(), &salt)
        .map_err(|e| anyhow::anyhow!("password hashing error: {e}"))?
        .to_string();
    Ok(hash)
}

/// Verify a password against a stored PHC string hash. Constant-time comparison.
pub fn verify_password(password: &str, stored_hash: &str) -> bool {
    let Ok(parsed) = PasswordHash::new(stored_hash) else {
        return false;
    };
    Argon2::default()
        .verify_password(password.as_bytes(), &parsed)
        .is_ok()
}

/// Basic length policy (min 8, max 128 chars).
pub fn valid_password_length(len: usize) -> bool {
    (8..=128).contains(&len)
}

// Keep costly Argon2 operations off the HTTP worker pool. The blocking task
// owns the permit, so disconnects do not release memory capacity prematurely.
static PASSWORD_SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);

async fn password_work<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> Result<T, crate::errors::ApiError> {
    let permit = PASSWORD_SLOTS
        .acquire()
        .await
        .map_err(|_| crate::errors::ApiError::internal())?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        work()
    })
    .await
    .map_err(|_| crate::errors::ApiError::internal())
}

pub(super) async fn hash_async(password: &str) -> Result<String, crate::errors::ApiError> {
    let password = password.to_owned();
    password_work(move || hash_password(&password))
        .await?
        .map_err(|_| crate::errors::ApiError::internal())
}

pub(super) async fn verify_async(
    password: &str,
    stored: String,
) -> Result<bool, crate::errors::ApiError> {
    let password = password.to_owned();
    password_work(move || verify_password(&password, &stored)).await
}
