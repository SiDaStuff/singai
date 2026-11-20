//! Cryptographically secure token generation and hashing.
//!
//! We generate 32-byte random tokens and store **only** their SHA-256 hash in
//! the database. The raw token is returned to the client exactly once (in a
//! Set-Cookie or an API response); if it is ever leaked from the DB it is
//! useless because only hashes are stored.

use rand::RngCore;
use sha2::{Digest, Sha256};

/// Number of random bytes in a session/verification token.
const TOKEN_BYTES: usize = 32;

/// Generate a raw random token as a URL-safe string.
pub fn generate_token() -> String {
    let mut bytes = [0u8; TOKEN_BYTES];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    encode_token(&bytes)
}

/// SHA-256 hash of the raw token bytes (always stored, never the raw token).
pub fn hash_token(token: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(token.as_bytes());
    let digest = hasher.finalize();
    hex_lower(&digest)
}

fn encode_token(bytes: &[u8]) -> String {
    // URL-safe base64 without padding for compactness.
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn hex_lower(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generate_and_hash_are_deterministic_for_token() {
        let t = generate_token();
        assert!(t.len() >= 40);
        // Hashing twice yields the same hash; raw token never equals its hash.
        let h1 = hash_token(&t);
        let h2 = hash_token(&t);
        assert_eq!(h1, h2);
        assert_ne!(t, h1);
    }

    #[test]
    fn two_tokens_are_distinct() {
        assert_ne!(generate_token(), generate_token());
    }
}
