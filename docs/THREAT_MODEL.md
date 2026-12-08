# Threat model (MVP)

## Goals

- **1:1 text** is end-to-end encrypted with the Signal Protocol (Double Ratchet).
- The **relay server** stores only opaque ciphertext envelopes and public key material.
- **Local data** is protected with SQLCipher (file encryption) and app lock: an app PIN is required on every install; a Strong biometric (fingerprint) is an optional shortcut on top.

## In scope

| Asset | Protection |
|-------|------------|
| Message plaintext on wire | Signal Protocol ciphertext in `message_envelopes.ciphertext` |
| Reaction emoji / target | Same Signal envelopes (`t=reaction`); server never sees emoji or target ids in plaintext |
| Media plaintext | Client-side AES-256-GCM; MinIO stores ciphertext only ([e2ee-media.md](./e2ee-media.md)) |
| Message history on device | SQLCipher `gdot.db`; plaintext columns inside DB after unlock |
| Identity / session keys | SQLCipher tables + `crypto_prekeys`; identity private key in `local_identity` |
| JWT / refresh tokens | `expo-secure-store` with `keychainAccessible: WHEN_UNLOCKED_THIS_DEVICE_ONLY` (device-bound; unavailable while phone locked). Not biometric-gated / not KEK-wrapped so background sync can still refresh. |
| DB encryption key (KEK) | **PIN (always):** KEK wrapped with Argon2id (native OpenSSL via react-native-quick-crypto; 64 MiB, `t=3`, `p=1`, or the 32 MiB floor on phones where 64 MiB takes > 1.6 s; settings stored in the blob, v3, bound into the AES-GCM AAD; blobs asking for less than 32 MiB / `t=3` are refused) + AES-256-GCM. Older scrypt blobs (`N=2^17` or `N=2^15`) still unlock and are re-wrapped as Argon2id on that unlock; a build without native Argon2 keeps native scrypt (never the JS implementation on a phone); wrapped blob in SecureStore without biometric gate. **Fingerprint shortcut (optional):** a second copy of the same KEK in `expo-secure-store` with `requireAuthentication` (Strong / Class 3). |

## App lock modes

- The app PIN is **required** for everyone (`lib/db/kek-manager.ts`, modes `pin` and `pin_biometric`) and always unwraps the KEK. Min length 8, max 128; letters, digits, and symbols are allowed (`lib/crypto/pin-kek.ts`).
- Fingerprint is an **optional shortcut** that can be turned on or off in Settings; it is never the only factor. Legacy fingerprint-only installs (`biometric_only`, before Phase 1 round 5) must set a PIN right after their next fingerprint unlock, with the same KEK.
- Wrong PINs are slowed down by `lib/crypto/pin-lockout.ts` (failure 2 → 1 s, 3 → 2 s, 4 → 5 s, 5 → 15 s, 6 → 60 s, 7 and later → 5 min; no wipe). Each attempt is stored as failed before the KDF runs, so killing the app mid-attempt does not skip it. The delay uses the wall clock (Phase 2 hardens this).
- The PIN-wrapped blob can be guessed offline by an attacker who extracts it from SecureStore; Argon2id at 64 MiB (memory-hard, so GPU / ASIC guessing gains less than with scrypt at the same time cost) makes each guess expensive, so a long PIN matters.

## Out of scope (MVP)

- Live calls, sealed sender
- Web client / SQLCipher on web
- Server-side message or media decryption
- Certificate pinning (documented in deployment guide for production)
- Hiding media metadata (size, timing, IP) — see [e2ee-media.md](./e2ee-media.md)

## Server trust

The server is an **honest relay**:

- Sees usernames, signed device lists (public keys, states; device names are sealed with the USK), device metadata, envelope metadata (ids, timestamps, sizes).
- Never receives identity private keys, message plaintext, or reaction emoji/targets (with a correct Signal client).
- Can drop, delay, or reorder messages; cannot forge valid ciphertext without breaking Signal.

## Client assumptions

- User keeps the device locked when unattended (the app locks as soon as it goes to the background: lock screen, DB closed).
- Unlocked device: plaintext is readable in memory and inside the open SQLCipher DB.
- Compromised OS/kernel can read memory while unlocked.
- The app PIN protects the local DB on every device; a short or guessable PIN weakens local confidentiality.

## Account identity (Phase 1)

- **No passwords.** The 24-word recovery code derives the Master Identity Key (MIK); each device has
  a hardware-backed device signing key (DSK). Login is a DSK challenge signature.
- **Signed device lists** form a hash chain logged in key transparency (KT). Contacts verify every
  version against the pinned MIK; the server cannot add a device to an account by itself.
  Release builds refuse to start without the KT public key ("This build is not configured").
- **New devices** are PENDING for 48 h (any active device can veto) unless the recovery code adds
  them instantly; contacts see an alert for every add/remove.
- **Lost or stolen phone:** remove it from another device with the recovery code, or recover the
  whole account on a new phone. The server tears down its tokens, mailbox and prekeys at once; it
  cannot read new 1:1 or group messages (group sender keys rotate). The phone wipes its local data
  when it next sees a verified list without itself. Messages it already had stay readable on it
  until then.
- **Identity-key rotation** is MIK-signed; contacts must accept the new safety number before
  sending resumes (never silent).
- **Software-key fallback** (secure hardware present but keys ended up in software) blocks sending
  until the phone is set up again.
- **Old clients** (no `X-Gdot-Client` or below `Client:MinVersion`) are refused with 426.
- **Phase 2:** removing a device does not yet rotate the USK (the removed device could still open
  device *names*, which are low-value metadata); multi-party approval policies.

## Known limitations

- **MVP crypto implementation:** Signal Protocol runs in **TypeScript** (`@privacyresearch/libsignal-protocol-typescript`, community port), not Signal’s official Rust `libsignal-client`. Production hardening should migrate to native libsignal (see follow-up plan).
- **Hermes TextDecoder:** iOS/Android load `lib/polyfills.ts` (`@borewit/text-codec`) at startup. The polyfill supplies missing encodings (`utf-16le`, `latin1`); it does not replace ratchet/curve math.
- **GPL-3.0:** The TS libsignal package is GPL-3.0-only — review licensing before commercial distribution.
- **SignalR JWT (WebSockets):** browsers/RN cannot set Authorization on the WS handshake, so the client still sends `access_token` as a query param. The server accepts it **only** on `/hubs/*` and strips it from the query string before request logging. Non-WS transports should use the Authorization header via `accessTokenFactory`.
- **Identity key change:** when a contact’s identity key changes, the client stores the new key as untrusted (`key_changed`), blocks sending until the user accepts (ChatRoom banner → safety number / accept), and still decrypts inbound so the user can see new-key messages while deciding.
- **Unknown senders**: inbound envelopes from devices without a local conversation are skipped until the user adds a contact.

## Verification tests

See E2EE plan §8: T1–T4, T6 (server integration tests + two-device manual T2).
