use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes256Gcm, Nonce,
};
use hkdf::Hkdf;
use rand::RngCore;
use sha2::Sha256;
use thiserror::Error;
use zeroize::Zeroizing;

/// Fixed encrypted status slot size in bytes for Option C2+:
/// 12-byte random nonce + 4-byte packed plaintext + 16-byte GCM auth tag = 32 bytes.
pub const SLOT_BYTES: usize = 32;
const NONCE_BYTES: usize = 12;
const PLAINTEXT_BYTES: usize = 4;
const TAG_BYTES: usize = 16;
const BUCKET_SECONDS: u64 = 300;
const ONLINE_BIT: u32 = 1u32 << 31;
const BUCKET_MASK: u32 = ONLINE_BIT - 1;
const HKDF_INFO: &[u8] = b"gdot/status-slot/v2";

/// Fixed test profile key used only as a fallback when no real profile key exists yet.
pub const FIXED_TEST_PROFILE_KEY: [u8; 32] = [
    0x67, 0x64, 0x6f, 0x74, 0x2d, 0x70, 0x69, 0x72,
    0x2d, 0x74, 0x65, 0x73, 0x74, 0x2d, 0x6b, 0x65,
    0x79, 0x2d, 0x76, 0x31, 0x2d, 0x72, 0x65, 0x70,
    0x6c, 0x61, 0x63, 0x65, 0x2d, 0x6d, 0x65, 0x21,
];

#[derive(Debug, Error)]
pub enum SlotError {
    #[error("invalid slot length: expected {SLOT_BYTES} bytes, got {0}")]
    InvalidLength(usize),
    #[error("HKDF key derivation failed")]
    KeyDerivation,
    #[error("slot encryption failed")]
    Encrypt,
    #[error("slot authentication or decryption failed")]
    Decrypt,
}

/// Plaintext status stored inside an encrypted 32-byte slot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StatusPayload {
    /// True if user is actively viewing the app right now (RAM-only on receiver).
    pub online: bool,
    /// Unix timestamp in seconds, rounded down to 5-minute (300 s) buckets.
    pub last_active_bucket_unix_s: u64,
}

impl StatusPayload {
    pub fn round_timestamp(unix_s: u64) -> u64 {
        (unix_s / BUCKET_SECONDS) * BUCKET_SECONDS
    }
}

fn derive_slot_key(profile_key: &[u8; 32]) -> Result<Zeroizing<[u8; 32]>, SlotError> {
    let hk = Hkdf::<Sha256>::new(None, profile_key);
    let mut out = Zeroizing::new([0u8; 32]);
    hk.expand(HKDF_INFO, out.as_mut()).map_err(|_| SlotError::KeyDerivation)?;
    Ok(out)
}

/// Encrypt a status payload into a fixed 32-byte AES-256-GCM slot bound to `slot_index` via AAD.
pub fn encrypt_slot(
    profile_key: &[u8; 32],
    slot_index: u32,
    payload: StatusPayload,
) -> Result<[u8; SLOT_BYTES], SlotError> {
    let key = derive_slot_key(profile_key)?;
    let cipher = Aes256Gcm::new_from_slice(key.as_ref()).map_err(|_| SlotError::Encrypt)?;
    let mut nonce_bytes = [0u8; NONCE_BYTES];
    rand::thread_rng().fill_bytes(&mut nonce_bytes);

    let bucket_index = ((payload.last_active_bucket_unix_s / BUCKET_SECONDS) as u32) & BUCKET_MASK;
    let packed: u32 = if payload.online { ONLINE_BIT | bucket_index } else { bucket_index };
    let plaintext = Zeroizing::new(packed.to_le_bytes());
    let aad = slot_index.to_le_bytes();
    let ciphertext = cipher
        .encrypt(Nonce::from_slice(&nonce_bytes), Payload { msg: plaintext.as_ref(), aad: &aad })
        .map_err(|_| SlotError::Encrypt)?;

    debug_assert_eq!(ciphertext.len(), PLAINTEXT_BYTES + TAG_BYTES);
    let mut out = [0u8; SLOT_BYTES];
    out[..NONCE_BYTES].copy_from_slice(&nonce_bytes);
    out[NONCE_BYTES..].copy_from_slice(&ciphertext);
    Ok(out)
}

/// Decrypt and authenticate a 32-byte status slot bound to `slot_index`.
pub fn decrypt_slot(
    profile_key: &[u8; 32],
    slot_index: u32,
    slot_bytes: &[u8],
) -> Result<StatusPayload, SlotError> {
    if slot_bytes.len() != SLOT_BYTES {
        return Err(SlotError::InvalidLength(slot_bytes.len()));
    }
    let key = derive_slot_key(profile_key)?;
    let cipher = Aes256Gcm::new_from_slice(key.as_ref()).map_err(|_| SlotError::Decrypt)?;
    let nonce = Nonce::from_slice(&slot_bytes[..NONCE_BYTES]);
    let aad = slot_index.to_le_bytes();
    let plaintext = Zeroizing::new(
        cipher
            .decrypt(nonce, Payload { msg: &slot_bytes[NONCE_BYTES..], aad: &aad })
            .map_err(|_| SlotError::Decrypt)?,
    );
    if plaintext.len() != PLAINTEXT_BYTES {
        return Err(SlotError::Decrypt);
    }
    let packed = u32::from_le_bytes([plaintext[0], plaintext[1], plaintext[2], plaintext[3]]);
    let online = (packed & ONLINE_BIT) != 0;
    let bucket_index = (packed & BUCKET_MASK) as u64;
    Ok(StatusPayload { online, last_active_bucket_unix_s: bucket_index * BUCKET_SECONDS })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encrypt_decrypt_roundtrip_and_aad_binding() {
        let payload = StatusPayload { online: true, last_active_bucket_unix_s: 1_767_100_612 };
        let ct = encrypt_slot(&FIXED_TEST_PROFILE_KEY, 42, payload).unwrap();
        assert_eq!(ct.len(), 32);
        let dec = decrypt_slot(&FIXED_TEST_PROFILE_KEY, 42, &ct).unwrap();
        assert_eq!(dec.online, true);
        assert_eq!(dec.last_active_bucket_unix_s, StatusPayload::round_timestamp(1_767_100_612));
        assert!(decrypt_slot(&FIXED_TEST_PROFILE_KEY, 43, &ct).is_err());
        let mut wrong_key = FIXED_TEST_PROFILE_KEY; wrong_key[0] ^= 0xff;
        assert!(decrypt_slot(&wrong_key, 42, &ct).is_err());
    }
}
