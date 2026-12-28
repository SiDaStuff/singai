//! Authenticated encryption for provider credentials.
//!
//! Provider API keys / tokens are sensitive. Before we ever store a real
//! provider credential, we encrypt it with AES-256-GCM using a 256-bit master
//! key supplied through `SING_CREDENTIAL_MASTER_KEY` (hex). We store only the
//! nonce + ciphertext. The master key is **never** committed to source control
//! and is **never** stored in the database.
//!
//! Live provider credentials are not stored in this milestone (no live provider
//! is authorized), but this module is the tested, ready path for when Logfare
//! authorization is approved.

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use rand::rngs::OsRng;

/// A master key for credential encryption (32 bytes).
#[derive(Clone)]
pub struct CredentialCipherkey {
    key: [u8; 32],
}

impl CredentialCipherkey {
    /// Build from the configured 256-bit master key.
    pub fn from_key(key: [u8; 32]) -> Self {
        CredentialCipherkey { key }
    }

    /// A fresh OS-random key used only by a single test fixture.
    #[cfg(test)]
    pub fn test_key() -> Self {
        Self::from_key(Aes256Gcm::generate_key(&mut OsRng).into())
    }
}

/// Encrypt a credential string. Returns `base64(nonce || ciphertext)`.
pub fn encrypt(cipher: &CredentialCipherkey, plaintext: &str) -> anyhow::Result<String> {
    let cipher_engine = Aes256Gcm::new_from_slice(&cipher.key)
        .map_err(|_| anyhow::anyhow!("invalid cipher key"))?;

    let nonce_bytes: [u8; 12] = rand::Rng::gen(&mut OsRng);
    let nonce = Nonce::from_slice(&nonce_bytes);

    let ciphertext = cipher_engine
        .encrypt(nonce, plaintext.as_bytes())
        .map_err(|_| anyhow::anyhow!("encryption failed"))?;

    // Pack nonce || ciphertext.
    let mut combined = Vec::with_capacity(nonce_bytes.len() + ciphertext.len());
    combined.extend_from_slice(&nonce_bytes);
    combined.extend_from_slice(&ciphertext);

    use base64::Engine;
    Ok(base64::engine::general_purpose::STANDARD.encode(&combined))
}

/// Decrypt a stored credential string produced by [`encrypt`].
pub fn decrypt(cipher: &CredentialCipherkey, encoded: &str) -> anyhow::Result<String> {
    use base64::Engine;
    let combined = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|_| anyhow::anyhow!("invalid credential encoding"))?;
    if combined.len() < 12 {
        anyhow::bail!("credential payload too short");
    }

    let (nonce_bytes, ciphertext) = combined.split_at(12);
    let cipher_engine = Aes256Gcm::new_from_slice(&cipher.key)
        .map_err(|_| anyhow::anyhow!("invalid cipher key"))?;
    let nonce = Nonce::from_slice(nonce_bytes);

    let plaintext = cipher_engine
        .decrypt(nonce, ciphertext)
        .map_err(|_| anyhow::anyhow!("decryption failed (wrong key or tampered data)"))?;
    String::from_utf8(plaintext).map_err(|_| anyhow::anyhow!("invalid credential utf8"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_preserves_plaintext() {
        let k = CredentialCipherkey::test_key();
        let secret = "sk-live-1234567890";
        let enc = encrypt(&k, secret).unwrap();
        assert_ne!(enc, secret);
        let dec = decrypt(&k, &enc).unwrap();
        assert_eq!(dec, secret);
    }

    #[test]
    fn wrong_key_fails() {
        let enc = encrypt(&CredentialCipherkey::test_key(), "zzz").unwrap();
        let wrong = CredentialCipherkey::test_key();
        assert!(decrypt(&wrong, &enc).is_err());
    }
}
