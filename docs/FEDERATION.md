# GDOT-chat Server-to-Server Federation (Round 9)

GDOT-chat supports **allow-list Server-to-Server (S2S) Federation** so users on separately operated GDOT-chat servers can discover each other (`username@server-domain`), exchange end-to-end encrypted 1:1 messages (including Sealed Sender), stream encrypted `.genc` media attachments, and participate in Home-Server Anchored federated groups — **without phones ever connecting directly to remote servers**.

---

## 1. Design Principles

- **OFF by default:** `Federation:Enabled` defaults to `false`. Single-server deployments expose no `/.well-known/gdot-federation` or `/v1/s2s/*` routes (both return `404`).
- **Strict operator allow-list (no open federation):** A server only accepts S2S requests from and dials peers explicitly listed and Ed25519 key-pinned in `Federation:Peers`. There is no arbitrary DNS-based TOFU dialing.
- **Zero direct client-to-remote connections:** Phones communicate **only** with their own home server (`/v1/federation/*`), which proxies lookups, `libsignal` PQXDH/Kyber-1024 prekey fetches, messages, encrypted media, and group sync over signed `/v1/s2s/*` calls.
- **Intranet & LAN ready:** Works with private IPs, private CAs, and air-gapped LANs via `Federation:AllowPrivateAddresses = true` (default `false`), with zero external internet dependencies.
- **Blast-radius isolation:** Every peer has an independent circuit breaker, per-peer rate limits, durable Postgres `federated_outbox` retries with exponential backoff (fair `FOR UPDATE SKIP LOCKED` claiming capped per peer by `OutboxMaxPerPeerPerBatch`, up to `OutboxMaxConcurrentPeers` peers dispatched in parallel under a `LockedUntil` lease of `OutboxLeaseSeconds` that other replicas reclaim if it expires, and batched purge of delivered/dead-letter rows after `OutboxRetentionDays`), and instant operator revocation.

---

## 2. Operator Configuration & Discovery

### Enabling Federation
Configure `Federation` in `appsettings` or environment variables (keeping private keys **outside git**):

```json
{
  "Federation": {
    "Enabled": true,
    "ServerDomain": "server-a.example",
    "SigningKeyPath": "/etc/gdot-chat/federation-ed25519.key",
    "AllowPrivateAddresses": false,
    "OutboxTtlHours": 72,
    "OutboxBatchSize": 50,
    "OutboxMaxPerPeerPerBatch": 10,
    "OutboxMaxConcurrentPeers": 8,
    "OutboxLeaseSeconds": 120,
    "OutboxRetentionDays": 7,
    "OutboxPurgeBatchSize": 1000,
    "OutboxPurgeIntervalMinutes": 60,
    "MaxAttachmentProxyBytes": 1073741824,
    "Peers": [
      {
        "Domain": "server-b.example",
        "BaseUrl": "https://server-b.example",
        "PublicKeyBase64": "<32-byte Ed25519 public key from peer /.well-known/gdot-federation>",
        "KtPublicKey": "<required outside Development/Testing: 32-byte Ed25519 KT public key (Base64) from peer /.well-known/gdot-federation>",
        "CaPins": ["<optional SPKI SHA-256 base64 pin>"],
        "Enabled": true
      }
    ]
  }
}
```

### Discovery Endpoint (`GET /.well-known/gdot-federation`)
When enabled, the server publishes its public federation descriptor (unauthenticated, for out-of-band operator key exchange):
- `protocolVersion`, `enabled`, `serverDomain`, `serverId`
- `federationPublicKey`, `ktPublicKey`, `senderCertPublicKey`, `libSignalTrustRootPublicKey`
- `ktWitnesses`, `ktWitnessQuorum`, `caPins`

---

## 3. S2S Request Authentication (`gdot/s2s-req/v1`) & Replay Protection

Every request to `/v1/s2s/*` is authenticated by `S2SAuthFilter` using Ed25519 signatures over a canonical payload:

```
gdot/s2s-req/v1
<METHOD>
<PATH_AND_QUERY>
<SHA256_HEX(BODY)>
<ORIGIN_DOMAIN>
<DESTINATION_DOMAIN>
<TIMESTAMP_MS>
<NONCE>
```

Headers:
- `X-Gdot-Origin`: normalized sender server domain (must match an active entry in `Federation:Peers`)
- `X-Gdot-Destination`: normalized receiver server domain (must match own `Federation:ServerDomain`)
- `X-Gdot-Timestamp`: Unix epoch milliseconds (enforced within +/- 60 seconds)
- `X-Gdot-Nonce`: single-use random nonce (checked against an in-memory replay cache)
- `X-Gdot-Signature`: Base64 64-byte Ed25519 signature verified against the allow-listed peer's `PublicKeyBase64`
- `X-Gdot-Idempotency-Key` (optional): deduplicates retried deliveries

---

## 4. SSRF Protection & Intranet Peering

- Outbound S2S calls only dial `BaseUrl` values configured in `Federation:Peers`, with `AllowAutoRedirect = false` (HTTP `3xx` redirects are explicitly rejected).
- `SsrfGuard` resolves target hostnames and blocks loopback, RFC-1918 private ranges, link-local, and cloud metadata IPs (`169.254.169.254`, `fd00::/8`, etc.) unless the operator explicitly sets `Federation:AllowPrivateAddresses = true` for domestic/intranet peering.
- Optional per-peer SPKI TLS certificate pinning (`CaPins`) is enforced on `HttpClientHandler.ServerCertificateCustomValidationCallback`.

---

## 5. End-to-End Key Transparency & Anti-Downgrade Pinning

Even though lookups traverse the user's home server (`/v1/federation/lookup?handle=bob@server-b.example`), the **phone itself** verifies:
1. **Remote server trust pinning (`federated_server_trust` in SQLCipher migration 028):** On first contact with a remote domain, the client pins `serverId`, `federationPublicKey`, `ktPublicKey`, `senderCertPublicKey`, `libSignalTrustRootPublicKey`, and `ktWitnessQuorum`. Any subsequent key change, key removal, or quorum downgrade is rejected (`TRUST_PIN_MISMATCH`), preventing even a compromised home server from silently swapping a remote server's keys.
2. **Remote KT witness quorum policy:**
   - **When `M > 0`:** Fail-closed — lookup is rejected unless at least `M` fresh valid witness cosignatures verify.
   - **When `M = 0`:** Allowed with an explicit UI warning badge (`No KT witnesses (M=0)`) so intranet/LAN servers without third-party witnesses can federate transparently.

---

## 6. Cross-Server Encrypted Media Proxy

Encrypted `.genc` media chunks remain on the sender's home server (object storage is never exposed externally):
1. Sender creates a federated attachment (`POST /v1/attachments` with `federated: true`). The server returns a deterministic, unforgeable 32-byte capability token (`federationDownloadToken = SHA256(Ed25519_Sign("gdot/fed-att-tok/v1|" + attachmentId))`).
2. Sender uploads encrypted `.genc` chunks and places `(attachmentId, senderServerDomain, federationDownloadToken, mediaKey, noncePrefix)` inside the E2EE Signal message.
3. Recipient's phone requests `GET /v1/federation/attachments/{serverDomain}/{attachmentId}` on its own home server with `X-Gdot-Download-Token`.
4. Recipient's home server signs `GET /v1/s2s/attachments/{attachmentId}` to the sender's server, enforces `Federation:MaxAttachmentProxyBytes` (default `1 GiB` / `1073741824` bytes, matching `Attachments:MaxSizeBytes` and client `MAX_ATTACHMENT_BYTES`; values `<= 0` fall back to `1 GiB`), and streams the encrypted `.genc` bytes straight to the recipient's phone using a bounded stream and a ~64 KB pooled buffer (zero full-file buffering in RAM). Recipient identity is never disclosed to the sender's server.

---

## 7. Home-Server Anchored Federated Groups

- **`GroupMembershipCodec` v2 (additive):** Extends v1 wire format (`version = 2`) with optional length-prefixed UTF-8 `serverDomain` per member on `Genesis`, `Add`, and `Rejoin` ops while keeping v1 local groups 100% byte-for-byte unchanged.
- **Sync & Membership Ops:** The group creator's home server anchors the group (`POST /v1/federation/groups`) and pushes `POST /v1/s2s/groups/{groupId}/sync` to each participating remote peer server (`O(servers)`). Remote peers can fetch signed ops via `GET /v1/federation/groups/{groupId}/ops?homeServerDomain=...` -> `GET /v1/s2s/groups/{groupId}/ops`.
- **Batched `O(servers)` Message Fan-Out:** `POST /v1/federation/groups/{groupId}/messages` groups recipient envelopes by target `serverDomain`, persists one durable `federated_outbox` item per remote peer server, and delivers batched envelopes to `POST /v1/s2s/groups/{groupId}/messages` with per-item idempotency deduplication and SignalR delivery to local member devices.

---

## 8. Instant Peer Revocation

To cut off a misbehaving or compromised peer server immediately:
1. Set `Enabled: false` (or remove the peer) in `Federation:Peers`.
2. `S2SAuthFilter` immediately rejects all inbound requests from that domain (`403`), and `FederationHttpClient` refuses all outbound requests (`403`).
3. Local users and all other allow-listed peers continue operating unaffected.

---

## 9. S2S Mesh Relay (Option A+, D-04)

Normally a server delivers directly to the destination server. If that direct path is down or blocked, the **mesh relay** lets the message hop through other allow-listed peers (`A → B → … → C`) without those relays learning who is talking to whom.

### 9.1 What relays see vs what only the destination can read

Each relayed message is a `RelayEnvelope` with two layers:

| Outer envelope (visible to every relay) | Inner envelope (only destination `C` can decrypt) |
| --- | --- |
| `RelayId`, `DestinationDomain`, `HopCount`, `MaxHops`, `VisitedDomains`, `ExpiresAtUtc`, ephemeral public key, nonce, ciphertext | `OriginDomain`, allow-listed target path, the original S2S payload (still Signal/Sealed-Sender encrypted), timestamp, Ed25519 origin signature |

A relay never sees the origin server, the recipient user, the request type, or the real message size.

### 9.2 Cryptography

- **Encryption:** ephemeral **X25519** key agreement with the destination's relay key, **HKDF-SHA256** key derivation, **AES-256-GCM**. The outer routing fields are bound as AAD, so tampering is detected.
- **Padding:** the inner envelope is padded to fixed buckets of **2 / 8 / 32 / 128 / 512 KiB**.
- **Origin authenticity:** the inner envelope carries an **Ed25519** signature by the origin server, verified by `C` against the pinned peer key.
- **Relay key publication:** each server publishes `RelayEncryptionPublicKey` on `/.well-known/gdot-federation` and `/v1/federation/info`. Operators may pin it per peer with `Federation:Peers[n]:RelayEncryptionPublicKey`. If `Federation:Relay:EncryptionPrivateKeyBase64` / `EncryptionKeyPath` are not set, the X25519 key is derived from the federation Ed25519 seed via HKDF-SHA256 (domain-separated).

### 9.3 Endpoints (all behind `S2SAuthFilter`, i.e. signed `gdot/s2s-req/v1` requests from allow-listed peers)

| Endpoint | Purpose |
| --- | --- |
| `POST /v1/s2s/routes` | Signed path-vector route announcements from a neighbor |
| `POST /v1/s2s/relay` | Accept a `RelayEnvelope`: deliver locally if we are the destination, otherwise forward (only if `AllowRelayTransit` is on) |
| `POST /v1/s2s/relay/receipt` | Ed25519-signed `RelayReceipt` proving end-to-end delivery |

### 9.4 Routing and failover

- **Route gossip:** `MeshRouteGossipWorker` periodically sends signed route announcements (`GossipIntervalSeconds`, routes expire after `RouteTtlSeconds`). Operators can add `StaticRoutes` (pinned backup relays per destination, highest priority) and `DefaultRelayPeers` (global fallback).
- **Direct first:** `FederatedOutboxWorker` always tries the direct peer first, then up to `MaxDisjointFailoverPaths` **node-disjoint** relay paths.
- **Mid-flight rerouting:** because relays know `DestinationDomain`, a relay can pick another next hop when its downstream hop is dead or blocked.
- **Black-hole circuit breaker:** if a relay path repeatedly fails to produce a signed `RelayReceipt` (`BlackHoleThreshold` misses after `BlackHoleGraceSeconds`), that route is opened (bypassed) for `RouteCircuitOpenSeconds`.

### 9.5 Abuse, replay and loop protection

- **Replay dedup:** every `RelayId` is recorded in `relay_seen_entries` (kept `SeenEntryRetentionHours`, default 72 h, purged in batches by `FederatedOutboxWorker`).
- **Loops:** envelopes whose `VisitedDomains` already contain this server are rejected.
- **Hop caps:** `DefaultMaxHops` = 3, hard cap 5 (`MaxHopsCap` can only lower it). Envelopes also expire (`EnvelopeTtlSeconds`).
- **Limits:** per-peer `RelayRateLimitPerMinute` (120) and `RouteRateLimitPerMinute` (30), `MaxRelayBodyBytes` (1 MiB), `MaxRouteAnnouncementDestinations` (200).

### 9.6 Configuration (`Federation:Relay`)

Everything is **off by default**: `Federation:Relay:Enabled = false`, and a server does not forward other servers' traffic unless the peer opts in with `AllowRelayTransit`.

```json
"Federation": {
  "Relay": {
    "Enabled": true,
    "DefaultMaxHops": 3,
    "MaxHopsCap": 5,
    "GossipIntervalSeconds": 60,
    "RouteTtlSeconds": 300,
    "EnvelopeTtlSeconds": 3600,
    "SeenEntryRetentionHours": 72,
    "RelayRateLimitPerMinute": 120,
    "RouteRateLimitPerMinute": 30,
    "MaxRelayBodyBytes": 1048576,
    "MaxDisjointFailoverPaths": 2,
    "BlackHoleThreshold": 3,
    "BlackHoleGraceSeconds": 30,
    "RouteCircuitOpenSeconds": 120,
    "StaticRoutes": [ { "DestinationDomain": "c.example", "RelayPeers": [ "b.example" ] } ],
    "DefaultRelayPeers": [ ]
  }
}
```

Environment-variable form: `Federation__Relay__Enabled=true`, `Federation__Relay__DefaultMaxHops=3`, etc. Keep `EncryptionPrivateKeyBase64` / `EncryptionKeyPath` out of git like the signing key.

### 9.7 Database migration

EF Core migration `20261223054133_AddFederationMeshRelay` adds the `relay_seen_entries` table and relay columns on `federated_peers` and `federated_outbox`. Apply it with the normal migration step (see [OPERATIONS.md](OPERATIONS.md)). For threat analysis see [THREAT_MODEL.md](THREAT_MODEL.md).

> Not to be confused with the **phone-to-phone mesh** in [MESH.md](MESH.md), which works between nearby phones without any server.

## 10. Federated Profile Photos and Online Status

Besides attachments, federation also proxies profile photos and private online status:

- Profile photos: the recipient's phone asks its own home server with `GET /v1/federation/profile-photos/{serverDomain}/{blobId}` and the `X-Gdot-Download-Token` header. The home server fetches the encrypted blob from the other server with `GET /v1/s2s/profile-photos/{blobId}`.
- Online status: `GET /v1/federation/status/meta/{serverDomain}` and `POST /v1/federation/status/query/{serverDomain}` on the home server, forwarded as `GET /v1/s2s/status/meta` and `POST /v1/s2s/status/query`. PIR hides which contact's status is queried. It does not hide IP addresses.
