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
