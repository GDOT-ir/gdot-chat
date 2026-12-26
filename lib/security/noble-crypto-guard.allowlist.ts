/**
 * By-design allow-list for lib/security/noble-crypto-guard.test.ts.
 *
 * Only genuinely non-PERF-32 small-payload, KDF, or web-fallback modules belong here.
 * PERF-32 files (lib/media/media-at-rest.ts, lib/backup/backup-crypto.ts,
 * lib/history/history-protocol.ts) are intentionally NOT allow-listed so the guard fails on them.
 */
export interface NobleAllowlistEntry {
  category: "PIN-KDF" | "SMALL-ENVELOPE" | "IDENTITY-RECORD" | "METADATA-HASH";
  reason: string;
}

export const NOBLE_CRYPTO_ALLOWLIST: Readonly<Record<string, NobleAllowlistEntry>> = Object.freeze({
  // --- PIN KDF / key wrap (small payloads or web-only fallback; native Argon2id/scrypt used on device) ---
  "lib/crypto/pin-kek.ts": {
    category: "PIN-KDF",
    reason: "Wraps/unwraps a single 32-byte DB KEK once per unlock (not bulk media); KDF itself runs natively.",
  },
  "lib/crypto/pin-argon2.ts": {
    category: "PIN-KDF",
    reason: "Shared Argon2id module holding reference fallback for non-native tests/web; phones require native module.",
  },
  "lib/crypto/pin-argon2.web.ts": {
    category: "PIN-KDF",
    reason: "Web build has no native Argon2id binding; uses @noble/hashes RFC 9106 reference.",
  },
  "lib/crypto/pin-scrypt.ts": {
    category: "PIN-KDF",
    reason: "Legacy v1/v2 scrypt unwrap path with web/test fallback; phones require native module.",
  },
  "lib/crypto/pin-scrypt.web.ts": {
    category: "PIN-KDF",
    reason: "Web build has no native scrypt binding; uses @noble/hashes.",
  },

  // --- Small control-plane envelopes (< 1-4 KB, infrequent) ---
  "lib/crypto/sealed-sender.ts": {
    category: "SMALL-ENVELOPE",
    reason: "Small sealed-sender envelope alongside @noble/curves x25519/ed25519 (not bulk PERF-32 path).",
  },
  "lib/crypto/sender-keys.ts": {
    category: "SMALL-ENVELOPE",
    reason: "Small group message ratchet step (not bulk PERF-32 path).",
  },
  "lib/session/auth-store.ts": {
    category: "SMALL-ENVELOPE",
    reason: "Encrypts tiny auth token record (< 1 KB) infrequently.",
  },
  "lib/session/disappearing/ephemeral-bucket-cipher.ts": {
    category: "SMALL-ENVELOPE",
    reason: "Small ephemeral bucket metadata cipher (not bulk media/backup).",
  },
  "lib/telemetry/crash-storage.ts": {
    category: "SMALL-ENVELOPE",
    reason: "Small crash report buffer encrypted infrequently.",
  },
  "lib/db/local-key-envelope.ts": {
    category: "SMALL-ENVELOPE",
    reason: "Small 32-byte key envelope unwrap at unlock.",
  },
  "lib/db/duress-verifier.ts": {
    category: "SMALL-ENVELOPE",
    reason: "Tiny HKDF/SHA-256 duress verifier check.",
  },

  // --- Identity / device-linking records & CSPRNG helpers (tiny, infrequent) ---
  "lib/identity/contact-verification.ts": {
    category: "IDENTITY-RECORD",
    reason: "SHA-512 safety-number fingerprint computation (tiny, user-initiated).",
  },
  "lib/identity/device-linking/approval-crypto.ts": {
    category: "IDENTITY-RECORD",
    reason: "One-time device-linking approval envelope paired with x25519.",
  },
  "lib/identity/device-linking/device-management.ts": {
    category: "IDENTITY-RECORD",
    reason: "Uses @noble/hashes/utils randomBytes only.",
  },
  "lib/identity/device-linking/new-device.ts": {
    category: "IDENTITY-RECORD",
    reason: "One-time device-linking handshake hash + randomBytes.",
  },
  "lib/identity/device-linking/qr.ts": {
    category: "IDENTITY-RECORD",
    reason: "SHA-256 digest of QR payload (tiny, one-time).",
  },
  "lib/identity/device-list.ts": {
    category: "IDENTITY-RECORD",
    reason: "Signed device-list metadata record (small, infrequent).",
  },
  "lib/identity/group-membership.ts": {
    category: "IDENTITY-RECORD",
    reason: "SHA-256 hash over small group membership statement.",
  },
  "lib/identity/hash.ts": {
    category: "IDENTITY-RECORD",
    reason: "Small identity hash helper.",
  },
  "lib/identity/identity-alerts.ts": {
    category: "IDENTITY-RECORD",
    reason: "Uses @noble/hashes/utils randomBytes only.",
  },
  "lib/identity/merkle.ts": {
    category: "IDENTITY-RECORD",
    reason: "KT Merkle inclusion proof verification (small hashes).",
  },
  "lib/identity/mik.ts": {
    category: "IDENTITY-RECORD",
    reason: "MIK key derivation helper (32-byte key, infrequent).",
  },
  "lib/identity/record-protection.ts": {
    category: "IDENTITY-RECORD",
    reason: "Uses XChaCha20-Poly1305 (no native fast-crypto backend yet).",
  },
  "lib/identity/recovery-code.ts": {
    category: "IDENTITY-RECORD",
    reason: "Recovery-code generation/digest (tiny, one-time).",
  },
  "lib/identity/software-keys.ts": {
    category: "IDENTITY-RECORD",
    reason: "Software key fallback paired with P-256 (tiny, infrequent).",
  },
  "lib/identity/usk.ts": {
    category: "IDENTITY-RECORD",
    reason: "Uses @noble/hashes/utils randomBytes only.",
  },

  // --- Small metadata hashes / CSPRNG (not bulk encryption) ---
  "lib/backup/backup-format.ts": {
    category: "METADATA-HASH",
    reason: "Small backup header/manifest digest (bulk cipher is in backup-crypto.ts, flagged by PERF-32).",
  },
  "lib/backup/backup-passphrase.ts": {
    category: "METADATA-HASH",
    reason: "Uses @noble/hashes/utils randomBytes only for passphrase generation.",
  },
  "lib/servers/pin-rotation.ts": {
    category: "METADATA-HASH",
    reason: "Small SPKI pin-rotation statement digest paired with P-256.",
  },
  "lib/servers/profile-namespace.ts": {
    category: "METADATA-HASH",
    reason: "Tiny HKDF/SHA-256 namespace prefix derivation.",
  },
  "lib/servers/server-tag.ts": {
    category: "METADATA-HASH",
    reason: "Tiny SHA-256 server-tag derivation.",
  },
});

export const NOBLE_CRYPTO_ALLOWLIST_CAPS: Readonly<Record<string, number>> = Object.freeze({
  "PIN-KDF": 5,
  "SMALL-ENVELOPE": 7,
  "IDENTITY-RECORD": 15,
  "METADATA-HASH": 5,
});

