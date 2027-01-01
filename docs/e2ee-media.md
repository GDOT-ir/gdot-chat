# End-to-end encrypted media

E2EE means the relay cannot decrypt the media. It does not hide metadata such as timing, size, or IP addresses.

Metadata *inside* the file (location, device model, capture dates, XMP, appended data) is removed on the sender before encryption, fail closed — see `lib/media/sanitize` and THREAT_MODEL.md "Media metadata (Phase 2 round 7)".

The server may temporarily store encrypted ciphertext, but this is not permanent media storage. Downloads use a download token and do not acknowledge completion, so the server removes attachments when their TTL ends (or when the sender deletes them).

## 1. Threat model

**In scope**

- 1:1 voice messages, video messages, and other recorded media files up to the configured size limit (default 1 GiB).
- Confidentiality and authenticity of media plaintext against the ASP.NET relay, the object store (RustFS), and network observers.
- Delivery of the media key only inside an existing Signal-encrypted control message.

**Out of scope**

- Live calls, groups, multi-device fan-out.
- Hiding attachment existence, size, chunk count, timing, or IP addresses.
- Encrypting decrypted media files at rest on the device (SQLCipher protects DB rows, not the media file).
- Identity verification beyond the existing Safety Number flow.

**Honest relay**

The server may see sender/recipient device IDs, attachment IDs, plaintext size, chunk counts, ciphertext sizes, timestamps, and HTTP metadata. It must never see media plaintext, the AES media key, Signal private keys, or plaintext filenames stored only in the Signal descriptor.

## 2. Architecture

```
Signal = key/control plane
RustFS (object store) = temporary ciphertext data plane
ASP.NET = authenticated opaque relay
Device = only place where media is encrypted/decrypted
```

```
Alice device
  | plaintext exists only locally
  | AES-256-GCM chunk encryption
  v
encrypted chunks --HTTPS--> ASP.NET --private network--> RustFS
  |
  +-- Signal-encrypted JSON descriptor (contains key) --> Bob
                                                          |
                                                          v
                                              download chunks, decrypt locally
```

`POST /v1/messages` never carries media bytes. It only carries small Signal ciphertext.

## 3. Signal control plane

New application plaintext is a versioned envelope.

Text:

```json
{ "v": 1, "t": "text", "text": "hello" }
```

Media:

```json
{
  "v": 1,
  "t": "media",
  "kind": "voice",
  "attachmentId": "<uuid>",
  "algorithm": "A256GCM-CHUNKED-V1",
  "size": 1842731,
  "chunkSize": 4194304,
  "chunkCount": 1,
  "mimeType": "audio/mp4",
  "durationMs": 12750,
  "key": "<base64url>",
  "noncePrefix": "<base64url>"
}
```

Optional Signal-only fields: `fileName`, `caption`, `width`, `height`.

Legacy decrypted strings remain text. Recipients parse `v=1` typed JSON when valid; otherwise they treat the plaintext as a pre-migration text message. Media descriptors are never rendered as text bubbles.

Server `MessageType` stays Signal 2/3. The server does not learn `voice` vs `video`.

## 4. Attachment data plane

Clients call:

| Method | Path | Who |
|--------|------|-----|
| POST | `/v1/attachments` | sender |
| PUT | `/v1/attachments/{id}/chunks/{index}` | sender |
| GET | `/v1/attachments/{id}` | sender or recipient |
| POST | `/v1/attachments/{id}/complete` | sender |
| GET | `/v1/attachments/{id}/chunks/{index}/anonymous` | anyone holding the download token (`X-Gdot-Download-Token`) |
| DELETE | `/v1/attachments/{id}` | sender |

Signed-in routes authorize with JWT `device_id` (`ClaimsPrincipal.GetDeviceId()`). When Sealed Sender is enabled, uploads instead go through the anonymous sealed routes: the sender first gets a one-time token from `POST /v1/sealed/attachments/upload-token` (signed in), then creates, uploads, completes, or deletes through `/v1/sealed/attachments...` with `X-Gdot-Upload-Token`, so the stored sender device stays empty. If an anonymous upload fails, the client does not fall back to an identified upload. Downloads use the anonymous chunk route with the download token from the encrypted descriptor.

The Signal descriptor is sent only after `POST .../complete` succeeds.

## 5. Key generation

Each attachment gets a fresh 32-byte AES key and an 8-byte nonce prefix from a CSPRNG (`crypto.getRandomValues`, polyfilled with `expo-crypto` on Hermes). Keys are **not** derived from Signal keys, identity keys, usernames, device IDs, passwords, or conversation IDs.

## 6. Chunk encryption

Implementation: AES-256-GCM through `lib/crypto/fast-crypto.ts` (`lib/crypto/media-aead.ts`).

- Algorithm: AES-256-GCM (`A256GCM-CHUNKED-V1`)
- Key: 32 bytes
- Tag: 16 bytes (ciphertext \|\| tag)
- Default plaintext chunk size: 4 MiB (server-configured)
- Ciphertext length: `plainChunk + 16` (last chunk uses remaining plaintext)

## 7. Nonce construction

```
chunkNonce = SHA-256("gdot-media-nonce-v2" || 0x1F || noncePrefix (8 bytes) || 0x1F || attachmentId || 0x1F || uint32_be(chunkIndex))[0..12]
```

12-byte GCM nonce (nonce v2), unique per chunk, and bound to the attachment ID. The same derivation is used by the JavaScript and native code.

## 8. AAD

Canonical binary AAD:

```
UTF-8("gdot-media-v1") || 0x1F || UTF-8(attachmentId) || 0x1F
|| uint32_be(chunkIndex) || uint32_be(chunkCount) || uint64_be(plaintextSize)
```

Moving a ciphertext chunk to another attachment or index fails authentication.

## 9. Upload protocol

1. Validate local file and size.
2. Generate key + nonce prefix.
3. Create the attachment (`POST /v1/attachments`, or the sealed anonymous route) with the recipient user or group and plaintext size, and register the hash of a fresh download token.
4. Read ~4 MiB from disk, encrypt, `PUT` raw `application/octet-stream`.
5. Repeat; resume from `GET /v1/attachments/{id}` uploaded chunk indexes.
6. `POST .../complete` — server verifies every object exists with the expected ciphertext size.
7. Signal-encrypt the descriptor and `POST /v1/messages`.

## 10. Download protocol

1. Decrypt Signal envelope and parse the descriptor.
2. Persist descriptor + key in SQLCipher.
3. ACK the Signal envelope **before** the full media download finishes.
4. Auto-download according to `stores/media-store.ts` (`never` = manual).
5. `GET` missing chunks, decrypt, write plaintext at the chunk offset.
6. After AEAD success and local size match, keep the decrypted file locally. No `download-complete` acknowledgement is sent; the server removes the ciphertext at the TTL.

## 11. Authorization

| Endpoint | Caller |
|----------|--------|
| create / PUT chunk / complete / DELETE | sender device |
| GET status | sender or recipient |
| GET anonymous chunk | anyone holding the download token |

Missing or expired attachments return 404. Wrong party returns 403. Invalid transfer state returns 409. Oversize create returns 413.

## 12. Object storage role (RustFS)

RustFS (the Compose service is still named `minio`) stores opaque objects named `attachments/{attachmentId}/{chunkIndex:D6}`.

Mobile clients never receive object-storage credentials or a public object-storage URL. The API process talks to `127.0.0.1:9000` on the host.

PostgreSQL stores only attachment lifecycle metadata (ids, sizes, chunk layout, status, TTL). No key, nonce, filename, or MIME type.

## 13. Object storage server-side encryption

E2EE does **not** depend on object-storage server-side encryption.

Local docker-compose leaves SSE off by default so development does not require a KMS. Production (SEC-15) runs RustFS with its **local KMS backend** and SSE-S3:

- `deploy/docker-compose.prod.yml` sets `RUSTFS_KMS_ENABLE=true`, `RUSTFS_KMS_BACKEND=local`, `RUSTFS_KMS_KEY_DIR=/kms` (dedicated `rustfskms` volume), `RUSTFS_KMS_LOCAL_MASTER_KEY` (required from `deploy/.env.prod`; generate with `openssl rand -base64 32`) and `RUSTFS_KMS_DEFAULT_KEY_ID=gdot-sse-default` on the `minio` service. `RUSTFS_KMS_ALLOW_INSECURE_DEV_DEFAULTS` is never enabled.
- The one-shot `minio-kms-perms` service makes `/kms` owned by uid 10001 with mode 0700 before RustFS starts (a fresh named volume is root-owned 0755, which RustFS rejects), and the one-shot `minio-kms-init` service creates the default KMS key if missing. The `api` waits for it.
- The `api` sets `Minio__UseServerSideEncryption: "true"`, so every chunk upload uses SSE-S3 via `SSES3()` (`x-amz-server-side-encryption: AES256`).
- On bucket initialization the API checks the bucket policy and removes it if it grants anonymous (`*`) access; a missing policy (`NoSuchBucketPolicy`) is the normal private default.
- Back up `RUSTFS_KMS_LOCAL_MASTER_KEY` and the `rustfskms` volume together; losing either makes SSE-encrypted attachments unreadable. A wrong master key makes RustFS refuse to start.

Do not put KMS secrets in source control.

## 14. TTL / deletion

Default attachment TTL is 7 days (configurable, independent of Signal envelope TTL). An hourly worker deletes expired stored objects and metadata, including incomplete uploads and abandoned ready attachments. Anonymous downloads do not delete ciphertext early. Deletion is idempotent; missing objects are tolerated.

## 15. Metadata leakage

Observers can infer that two devices exchanged a file of a given size at a given time. Chunk upload timing leaks transfer progress. This is expected for an honest-relay MVP.

## 16. Local plaintext media limitation

After decrypt, the playable file lives in app-private storage (`document/gdot-media/{attachmentId}.ext`). SQLCipher encrypts the media key and descriptor, not the media file itself. An unlocked or rooted device can read decrypted media.

## 17. Multi-device media (BUG-04)

One ciphertext upload serves every device. `POST /attachments` names the contact (`recipientUserId`) for 1:1 media or the group (`groupId`) for group media, never one device. The Signal descriptor (with the media key) is fanned out like any 1:1 / group message.

- **1:1:** every deliverable device of the contact and every other deliverable device of the sender may download. The sending device and other users get 403.
- **Group:** every deliverable device of an active member, except the sending device.
- **Deletion:** Because downloads are anonymous and send no completion acknowledgement, the blob is kept until the TTL ends (or the sender deletes it), not until every device has downloaded it.

## 18. Offline recipient

The sender can finish upload and send the Signal descriptor while the recipient is offline. Ciphertext remains in object storage until the TTL ends.

## 19. Malicious relay

A malicious relay can drop, delay, or truncate chunks, lie about status, or substitute ciphertext. AEAD authentication fails on substitution. It cannot recover the AES key from stored objects or metadata. It cannot forge a Signal descriptor.

## 20. Recovery / resume

Clients persist uploaded/downloaded chunk indexes in SQLCipher. After an app crash they skip completed chunks. Per-chunk HTTP timeout is 120 seconds. A 45-second whole-file timeout is not used.

## Configuration

| Setting | Default | Notes |
|---------|---------|--------|
| `Attachments:MaxSizeBytes` | 1 GiB | 413 when exceeded |
| `Federation:MaxAttachmentProxyBytes` | 1 GiB | federated attachment proxy cap (matches `Attachments:MaxSizeBytes` and client `MAX_ATTACHMENT_BYTES`); streamed with ~64 KB pooled buffer, 413 when exceeded |
| `Attachments:ChunkSizeBytes` | 4 MiB | server-enforced |
| `Attachments:TtlDays` | 7 | cleanup worker |
| `Attachments:MaxActivePerDevice` | 20 | create rejected with 409 |
| `Attachments:CreatePermitLimit` | 20 / device / hour | |
| `Attachments:ChunkPermitLimit` | 180 / device / minute | upload and download |
| `Minio:Endpoint` | `127.0.0.1:9000` | not exposed to phones |
| `VIDEO_RECORD_MAX_MS` | 20 minutes | product UX cap, not a protocol limit |

## Metadata stripping (FEAT-10, P2-04)

Before encryption, `lib/media/sanitize/` removes metadata that could identify the sender or device:

- **Images (`image.ts`):** EXIF/XMP/GPS are removed. Images whose orientation tag would be lost are **re-encoded with the rotation applied**, so they still display upright.
- **Color profiles (`icc.ts`):** Display P3 images get one **canonical**, vendor-neutral Display P3 ICC profile (so device-specific profile bytes cannot fingerprint the phone); sRGB/unknown profiles are dropped and other wide-gamut photos are converted to sRGB at re-encode.
- **Video (`mp4.ts`, `mp4-sei.ts`):** MP4 metadata boxes are removed, `hdlr` handler names and `stsd` encoder strings are normalized, and H.264/HEVC **SEI** user-data (which often contains encoder/device info) is stripped.
- **Documents:** PDF (`pdf.ts`) and Office (`office.ts`) metadata is removed.

## Lifecycle & cleanup (PERF-06, PERF-09)

- **Base64 (PERF-06):** `lib/crypto/encoding.ts` uses a fast lookup-table Base64 codec with strict validation (rejects bad characters and padding).
- **Server purge (PERF-09):** `AttachmentPurgeWorker` deletes expired attachments (`Attachments:TtlDays`, default 7) in batches; `AttachmentService` also cleans up orphaned MinIO objects.
