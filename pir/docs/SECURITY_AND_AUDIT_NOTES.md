# GDOT-chat Private Online Status (InsPIRe C2+) — External Crypto Auditor Notes

This document flags every parameter choice and operational assumption for external cryptographic review.

## 1. RLWE Parameter Choice (Single 56-bit NTT Prime)
- **Ring dimension:** `d = 2048`
- **Ciphertext modulus:** Single 56-bit NTT-friendly prime `q = 72,057,594,037,641,217` (`log2(q) = 56.00`, `q ≡ 1 (mod 4096)`).
- **Plaintext modulus:** `p = 65537` (Fermat prime F4, coprime with `d = 2048`).
- **Error distribution:** Discrete Gaussian `sigma = 6.4`, gadget base `2^19`, gadget length `3`.
- **Why single-prime instead of `inspire 0.2.0`'s `DEFAULT_CRT_MODULI`:** `inspire 0.2.0`'s 2-prime CRT modulus (`q ≈ 2^55.9`) has an upstream packing bug that breaks both `InspiRING` and `TreePacking`. Replacing the 2-prime CRT product with a single 56.00-bit prime preserves the same `log2(q) <= 56` 128-bit classical RLWE security level (Albrecht et al. LWE Estimator) while making `inspire 0.2.0`'s built-in `InspiRING` 1-ciphertext packing 100% bit-exact (32.1 KB response) with zero custom lattice code.
- **Auditor ask:** Confirm 128-bit classical security for `(d = 2048, log2(q) = 56.00, sigma = 6.4)` under `inspire 0.2.0`'s secret key distribution and verify noise growth margin for 16-column `InspiRING` packing.

## 2. Cached Keys & Rotation Model
- **Server global cache (`ServerGlobalCache`):** `PackParams` and `OfflinePackingKeys` derived from a random 32-byte `w_seed` generated once per sidecar boot. Contains no secret key material.
- **Client ephemeral session key (`PirClientSession`):** Fresh `RlweSecretKey` generated in RAM once per app session on a background thread; **never persisted to disk and never leaves the device**. Destroyed on lock, logout, duress wipe, or app restart (automatic per-session rotation).
- **Home server (Registered mode):** Client uploads public key-switching body `y_body` (~54.1 KB) once per session (`PUT /v1/status/session-key`). Sidecar caches `y_body` (~48 KB/active session) in RAM with a 30-minute idle TTL and explicit eviction on logout/lock/duress (`DELETE /v1/status/session-key`). Because `/v1/status/query` is already authenticated by the user's session JWT, session-scoped `y_body` reuse adds no new linkability on the home server.
- **Federated servers (Stateless mode):** Queries proxied to remote servers carry `y_body` inline (`POST /v1/s2s/status/query`) with 0 bytes/user server RAM. Reusing `y_body` within one session lets a remote server link queries from the same anonymous session on a given home server (without learning the user's identity or which contact is queried); per-session rotation bounds this window.
- **Shard anonymity set:** `shard_id` is sent in cleartext (`d = 2048` slots per shard), so each query's anonymity set is the 2,048 slots in that shard.

## 3. Slot Encryption Format (32-Byte AES-256-GCM)
- Key derived via `HKDF-SHA256(profileKey, info="gdot/status-slot/v2")`.
- Layout: `12-byte random nonce || 4-byte packed plaintext || 16-byte GCM tag` (`AAD = slot_index_u32_le`).
- Plaintext bit layout: `bit 31 = online`, `bits 0..30 = floor(unix_s / 300)` (5-minute buckets; 31-bit bucket counter valid for >20,000 years).
