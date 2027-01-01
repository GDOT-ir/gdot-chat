# Protocol summary

Full REST details are in this file and [server/README.md](../server/README.md); federation is in [FEDERATION.md](FEDERATION.md).

## Server endpoints (dev)

| Surface | URL |
|---------|-----|
| REST base | `https://localhost:5067/v1` |
| REST (HTTP) | `http://localhost:5066/v1` |
| SignalR hub | `https://localhost:5067/hubs/messages` (`scope:messages`, foreground full session) and `https://localhost:5067/hubs/notify` (`scope:notify`, locked background wake-only, content-free `EnvelopeAvailable` pings) |

Hub JWT: WebSockets use query param `access_token` (redacted server-side on `/hubs/*` only; see `lib/api/signalr-client.ts`). Prefer `accessTokenFactory` so non-WS transports can use the Authorization header.

## Client env

```bash
# Physical device on LAN
EXPO_PUBLIC_API_URL=https://192.168.x.x:5067/v1

# Android emulator (HTTP avoids dev cert setup)
EXPO_PUBLIC_API_URL=http://10.0.2.2:5066/v1
```

## REST (v1)

Every request carries `X-Gdot-Client: <app version>` (`lib/config.ts` `CLIENT_VERSION`, kept equal to
`package.json` / `app.json` by a test). A missing or older version than `Client:MinVersion`
(default `0.4.0`) gets **426 Upgrade Required** `{ error, minVersion }`; the app shows "Update required".
`Client:MinVersion` can be raised but never set below `0.4.0` (or to a non-version): the server fails at
startup, because older apps predate protocol v4 and USK rotation (`gdot.own.usk_update.v1`).

The server records each device's last valid `X-Gdot-Client` (normalised `MAJOR.MINOR.PATCH`, max 32
chars, written only when it changes) and returns it as `appVersion` on the owner's own
`GET /devices/me` only — never on user, prekey-bundle, device-list or other public endpoints. The
Devices screen shows it and flags another active own device that runs an older version.

Forward compatibility: a decrypted plaintext that is a raw JSON object with a `"type"` starting with
`gdot.` that no control handler consumed (e.g. a control message added in a newer release) is acked
and dropped silently — never stored or shown as a chat bubble. Chat messages are structured payloads
(`{"v":1,"t":"text","text":…}`), so a user typing such JSON as text is unaffected.

### Identity (Phase 1, no passwords)

- `GET /accounts/username-available?username=` → `{ username, available, reason: null|"taken"|"invalid" }`
- `POST /accounts` — genesis signed device list (MIK-signed) + first device bundle → account
- `GET /accounts/recovery?mik=<base64 MIK public key>` — anonymous, rate-limited: the account and
  its current signed list for a recovery code (404 when none)
- `POST /accounts/{userId}/device-lists` — next signed list version; the signatures are the
  authentication. `addedDevices` must hold exactly one bundle per **added or re-keyed** device
  (`BUNDLES_MISMATCH` otherwise). A removed device's tokens, mailbox and prekeys are torn down.
- `GET /accounts/{userId}/device-lists?fromVersion=` — the verified chain (contacts re-verify it)
- `POST /auth/challenge`, `POST /auth/verify` — login = DSK signature over a server nonce;
  `POST /auth/refresh`, `POST /auth/logout`. `/auth/register` and `/auth/login` (passwords) are gone.
- `/link-sessions/*` — QR device linking (pending 48 h add, recovery-code instant add, co-sign)
- `/kt/*` — key-transparency log; the app pins `EXPO_PUBLIC_KT_PUBLIC_KEY` (required in release builds)

Signer rules (client `lib/identity/transition.ts` = server `DeviceListValidator.cs`):

| Change | Who may sign |
|--------|--------------|
| Add a device instantly, revoke an ACTIVE device, recovery (replace all devices), USK rotation, re-certify devices endorsed by a removed device, re-key a device's Signal identity key | MIK (24-word recovery code) |
| Add a PENDING device (active after 48 h), endorse, veto a PENDING device | any ACTIVE device's DSK |
| Remove itself (logout) | that device's own DSK |

Usernames: trim + lower-case, then `^[a-z][a-z0-9_]{2,31}$` (client `lib/auth/username.ts` =
server `UsernameRules.cs`).

### Step 10 recovery and revocation

- **Recover on a new phone:** recovery code → MIK → `GET /accounts/recovery` → one MIK-signed list
  that removes every old device and adds this phone (USK rotated). Old phones get 401 and wipe
  themselves once they see a verified list without them.
- **Remove a device with the recovery code:** PENDING → veto, ACTIVE → revoke; devices it endorsed
  are re-certified in the same list. Since Phase 2 round 8 the same list also replaces the USK:
  a new key pair certified by the MIK, with every remaining device name re-sealed under it (names
  the removing device cannot read are cleared). Servers and clients refuse a USK change that
  keeps a name ciphertext from the old list (`USK_ROTATION_NAMES_NOT_RESEALED`). The removing
  device sends the new seed to every remaining active own device over Signal
  (`gdot.own.usk_update.v1`); a device that missed it sees its USK no longer matches the verified
  list ("stale") and asks again (`gdot.own.usk_request.v1`). A seed is adopted only when its
  public key equals the MIK-certified `uskPublic` of the freshly fetched verified list and the
  sender is an active own device; only devices holding the current USK answer requests. Contact
  cross-signatures made with the old USK are re-signed with the new one (same time).
- **Approval policies (Phase 2 round 9, device list format 2):** every list carries a policy
  block `{ pendingWindowHours 24–168, addMode pending|cosign, removeByDevices off|cosign }`
  (default 48 / pending / off; v1 must carry the default). The **previous** list's policy governs
  the next version, so a list can never relax the rules that judge it. Making the account
  stricter (longer window, `addMode: cosign`, `removeByDevices: off`) needs one active device (or
  two devices, or the MIK); making it weaker needs the MIK (`POLICY_WEAKEN_NEEDS_MIK`). A
  waiting-time add must end exactly `pendingWindowHours` after `issuedAt`; under
  `addMode: cosign` it is refused (`PENDING_ADD_FORBIDDEN_BY_POLICY`) and an instant add needs
  two devices or the MIK. Under `removeByDevices: cosign` two active devices (DSK2) may remove a
  third (REVOKE): never one of the signers (`REMOVAL_REMOVES_SIGNER`), never a device that
  endorsed another one still listed (`ENDORSER_REMOVED_NOT_RECERTIFIED`), and never together with
  a USK change (`USK_CHANGE_NEEDS_MIK`). The request travels device → device over Signal
  (`gdot.own.remove_cosign.v1`: draft body + first signature); the second device re-checks it
  against its own verified chain, co-signs and submits the DSK2 list to the normal
  `POST /accounts/{userId}/device-lists`. Servers and clients run the same validator (shared
  vectors `test-vectors/identity/device-list-v2.json`, `…-transitions-v2.json`). The minimum
  client version is 0.4.0 (older apps cannot read format 2 lists or speak protocol v4; `426`).
- **Logout** signs the device's own removal (DSK) when it is not the only device; the only device
  does a server-only logout.
- **Contacts** see `contact_device_removed`; their own group sender keys rotate for every group
  shared with that account.
- **Identity-key rotation** (Devices → Rotate key): new Signal identity key + prekeys, MIK-signed
  re-key, sessions dropped and restarted, own group sender keys rotated. Contacts get the critical
  "device key rotated by owner" alert and **sending to that account is blocked until they accept**
  the new safety number (`identity_changed`).
- **Software-key fallback:** if a phone with secure hardware ends up with keys in software storage,
  sending (1:1, group, media, reactions) is blocked and the composer shows why.

### Messaging

- `GET /users/search?q=`, `/users/{userId}`, `/users/{userId}/devices`
- `GET /users/{userId}/devices/{deviceId}/prekey-bundle` (428 when OTK exhausted)
- `PUT /devices/{deviceId}/prekeys`
- `POST /messages` → `{ envelopeId }`
- `GET /messages/pending?limit=50`
- `POST /messages/{envelopeId}/ack`
- `POST /attachments` `{ recipientUserId, sizeBytes }` (1:1) or `{ groupId, sizeBytes }` (group) → `{ attachmentId, chunkSizeBytes, chunkCount, expiresAt }`. Not tied to one device: all of the contact's devices / members' devices (and the sender's other devices for 1:1) may download; see [e2ee-media.md §17](./e2ee-media.md). Anonymous downloads do not send a `download-complete` acknowledgement, so attachment ciphertext is removed by the TTL (or when the sender deletes it).
- `PUT /attachments/{id}/chunks/{index}` (raw `application/octet-stream`)
- `GET /attachments/{id}`
- `POST /attachments/{id}/complete`
- `GET /attachments/{id}/chunks/{index}/anonymous` (raw ciphertext; `[AllowAnonymous]`, authorized by the `X-Gdot-Download-Token` header). The download token is carried inside the E2EE descriptor (`downloadToken`). The old signed-in chunk download and attachment `download-complete` routes were removed.
- `DELETE /attachments/{id}`

Decrypted Signal payloads are versioned JSON (`v=1`, `t=text|media|reaction|receipt|group_control|timer`). Legacy plaintext strings remain valid text. Media bytes never go through `/messages`. See [e2ee-media.md](./e2ee-media.md).

Every payload is inside the end-to-end encrypted plaintext; the server sees none of the fields below.

| `t` | Fields (besides `v`, `t`) | Notes |
|---|---|---|
| `text` | `text`, `clientMessageId?`, `kt?`, `exp?` | `clientMessageId` is the sender's stable id of the message (dedupe, receipts, reactions). Since the round 9 flake fix **group texts always carry it** (1:1 texts and media always did); a group text from an older app may be a raw string without it. |
| `media` | see e2ee-media.md, plus `clientMessageId?`, `kt?`, `exp?` | |
| `reaction` | `op`, `targetServerEnvelopeId`, `targetClientMessageId?`, `emoji`, `exp?` | see below |
| `receipt` | `messageIds[]` (client message ids), `kind?` (`delivered` default, or `read`), `groupId?` | A group receipt is still sent pairwise. Group envelopes do not trigger an automatic delivery receipt. |
| `group_control` | `event` (`added`, `removed`, `left`, `renamed`), `actorUserId`, `subjectUserId?`, `name?` | Sent through the group's sender-key channel. |
| `timer` | `ttlSec` (0 = off), `rev`, `dev`, `peerUserId?`, `groupId?` | see Disappearing messages below |
| `sync_sent` | `to` (contact user id), `ts` (sent time, ms), `inner` (the exact `text` / `media` / `reaction` / raw-text payload sent to the contact) | Phase 3 round 1, **own devices only** (see Own-device sync below). |
| `sync_read` | `items[]` of `{ c, g?, s?, m, a }`, `p?` (zero padding) | Phase 3 round 1, **own devices only**. |

### Own-device sync (Phase 3 round 1)

What one of our devices sends or reads shows on our other devices. Two payloads travel only between devices of the **same account**, over the 1:1 Signal channel (never through the server in plaintext):

- `sync_sent` ("sent transcript"): when we send a 1:1 text, media descriptor or reaction, our other active devices get `{ v:1, t:"sync_sent", to, ts, inner }` instead of a bare copy. They store it as **our** (outgoing) message in the chat with `to` (creating the chat if it was started elsewhere), with no unread badge; media is always downloaded. Timers still go to our devices in their own format; **receipts are no longer sent to our own devices**. Group messages need no transcript: the relay already fans group envelopes out to our other devices, which now store a group message from our own account as outgoing.
- `sync_read` ("I read these"): `{ v:1, t:"sync_read", items:[{ c, g?, s?, m, a }], p? }` — `c` = the contact's user id (1:1) or the group id (`g: true`), `s` = original sender, `m` = clientMessageId, `a` = the real read time (ms). At most 64 items; the JSON is padded with `p` (zeros) to 512 / 2048 / 16384 bytes so the count does not show; sent after a random delay of up to 30 s, batched, queued durably (`read_sync_outbox`), dropped after 8 days. The receiver marks the messages read (badge cleared) and starts their disappearing clock from `a` (never before the message arrived, never in the future; if the message was already displayed locally at a later time, the earlier `a` wins; if the resulting expiry is already due, the message and its media are purged and tombstoned immediately). A notice that arrives before its message is parked (`own_sync_parked`, 8 days) and applied when the message lands; the same for a contact's receipt that arrives before our transcript.

Acceptance: only on the direct channel, only when the decrypting Signal address is our own user id **and** a device that is ACTIVE in our verified, MIK-pinned device list (the Step 9 device gate), and never from this device itself. A sync payload from a contact, from a group channel, or malformed is consumed and dropped. Transcripts may not wrap receipts, control traffic or another sync payload; times are clamped to ±5 min of the relay's envelope time. Drafts, history from before linking, contacts, profile, settings and deletions are **not** synced in this round.

Local tables (SQLCipher migration 019): `message_reads` (message id, chat id, read time; the 1:1 badge is the number of incoming messages without a row — every message that existed before the upgrade counts as read), `read_sync_outbox`, `own_sync_parked`.

### Chat-history transfer (Phase 3 round 1b)

Copies every 1:1 chat and group from one ACTIVE device to another ACTIVE device of the same
account. Started from Devices on either phone; the old phone always confirms with the app PIN.

**QR (shown by the receiving phone, scanned by the sending phone; 10 min, one use, wiped after use
or when the screen closes):** `gdot-hist:v1:{transferId}:{newDeviceId}:{ephPubX25519 b64url}:{secret32 b64url}`.

**Key agreement.** The sender makes its own X25519 key and a 32-byte salt.
`transcript = "gdot/history/transcript/v1" ‖ tid ‖ src ‖ dst ‖ ephS ‖ ephN ‖ salt ‖ u32 listVersion ‖ u8 mediaMode`.
`root = HKDF-SHA256(X25519(ephS, ephN), salt = SHA256("gdot/history/qr/v1" ‖ secret ‖ salt), info = "gdot/history/root/v1" ‖ SHA256(transcript))`.
`proof = HMAC-SHA256(HKDF(secret, salt, "gdot/history/proof/v1"), transcript)` proves the sender saw the QR.
Each side signs `"gdot/history/sig/{source|target}/v1" ‖ SHA256(transcript)` with its DSK (P-256);
the other side checks it against the signed own-device list (`verifiedOwnChain`, both must be ACTIVE).

**Control messages** (own-device Signal session, never to contacts; strict parser):
`gdot.own.hist_key.v1` (tid, dst, eph, salt, lv, mode, proof, sig, est) → `hist_accept.v1` (sig) →
`hist_segment.v1` (seg, blob, size, chunks, psz, digest) ⇄ `hist_ack.v1` (seg, digest | resume) →
`hist_done.v1` (signed SHA256 over the list of (seg, digest)) → `hist_result.v1`; `hist_cancel.v1` any time.

**Segments.** The archive is framed records (u8 type + u32 length: 1 chat, 2 group, 3 message with
reactions/read/expiry/receipts, 4 attachment row, 5 attachment data = the at-rest media cipher
chunk unchanged). Records are cut into fixed 256 KiB chunks (0 = padding to the chunk end),
32 chunks per segment, segments end on record boundaries.
`segKey = HKDF(root, info = "gdot/history/seg/v1" ‖ u32 seg)`; each chunk AES-256-GCM with
nonce `u32 seg ‖ u32 idx ‖ u32 0` and AAD `domain ‖ tid ‖ seg ‖ idx ‖ count`. Segment numbers only
grow (also after a resume), so no key/nonce pair repeats. Two segments may be in flight.

**Relay: `/v1/history-blobs`** (ActiveDevice only; rate limits `history-create` 600/h, `history-chunk` 600/min):
`POST` {recipientDeviceId, sizeBytes} (same account, another device, both deliverable; 400 same device /
empty, 403 other account or pending device, 413 > 64 MiB, 409 > 6 open) → {blobId, chunkSizeBytes, chunkCount, expiresAt};
`PUT …/chunks/{i}` and `POST …/complete` (creator only); `GET …/chunks/{i}` (recipient only);
`POST …/download-complete` (recipient; deletes the blob); `DELETE` (either side).
Unfinished or unfetched blobs are deleted after 24 h (purge worker every 15 min). Table `history_blobs`.

**Receiver.** Imports idempotently by message client id (merges reactions/receipts, keeps the
earlier expiry, never brings back tombstoned or expired messages), verifies every media chunk with
its own media key before writing it, logs every created row in `history_import_items` and removes
exactly those rows if the transfer is cancelled or fails. State survives restarts (client
migration 021: `history_transfers`, `history_import_items`); after unlock both phones resume
from the last confirmed segment. Media modes: `all`, `recent` (30 days), `previews`.

#### Follow-up (Dec 16, 2026): media the old phone never downloaded

While exporting (not for the size estimate), for each media item the chosen mode includes
(`all`; `recent` = last 30 days; never `previews`) that is not on the old phone, the old phone
downloads it first through its normal download path (`MediaTransferService.downloadAttachment`, its
own relay access, chunks authenticated, stored at rest encrypted), with a 60 s timeout per item.
The copied data is then the at-rest cipher chunks, verified on import like any other media.
If the relay answers 404 (expired / deleted) the attachment record carries `gone: true` and the new
phone stores it as transfer state `unavailable` ("No longer available", no download button). Any
other failure or timeout copies the descriptor only, as before; the transfer continues.
The estimate counts such media, so the new phone's free-space check covers it.

#### Follow-up (Dec 16, 2026): screen on while copying, PIN to leave

The progress screen keeps the screen awake (expo-keep-awake, own tag) only while the transfer is
running (`waiting`, `sending`, `receiving`, `finishing`) and the screen is focused. It releases it
when the transfer pauses, ends, fails or is cancelled, and when the screen loses focus or unmounts.
Leaving the progress screen while a transfer runs (back button / gesture) asks for the app PIN
(`confirmPin`: lockout and duress rules as unlock); leaving does not stop the transfer. The app
lock is never held up: when the app locks, the screen is replaced without asking. The progress
screen shows only counts and sizes, never chat content.

### Expiry stamp `exp` (Phase 2 round 6)

`text`, `media` and `reaction` payloads may carry `"exp": { "ttlSec": <1..2419200> }` (at most 4 weeks). It is the timer the message was sent with; the receiver starts the clock when the message is first shown. A missing, zero, non-integer or too large value is ignored (no expiry). A message keeps the timer it was sent with, so a device that missed a timer change still applies the right one.

### Timer payload `t:"timer"` (Phase 2 round 6)

```json
{ "v": 1, "t": "timer", "ttlSec": 3600, "rev": 4, "dev": "<changing device id>", "peerUserId": "<1:1 only, for our own devices>", "groupId": "<group only>" }
```

`ttlSec` is 0 (off) or up to 4 weeks. `rev` grows per conversation; the highest `rev` wins, ties are broken by `dev`. 1:1: sent to the contact's devices and to our other devices. Groups: sent through the sender-key channel by an admin (non-admin timers are ignored). It is consumed by the receiver and never shown as a message.

### Reaction payload (E2EE)

Reactions are **not** stored or pushed in plaintext by the server. They are ordinary Signal envelopes whose plaintext is:

```json
{
  "v": 1,
  "t": "reaction",
  "op": "add" | "remove",
  "targetServerEnvelopeId": "<uuid of the reacted message envelope>",
  "targetClientMessageId": "<the sender's client message id of the reacted message (optional)>",
  "emoji": "👍"
}
```

The receiver resolves the reacted message in this order: (1) a local message whose server envelope id equals `targetServerEnvelopeId`; (2) a local message whose client id equals `targetClientMessageId`; (3) a local message whose client id equals `targetServerEnvelopeId` (old apps put a client id there when they had no envelope id). If nothing matches, the reaction is ignored. The reason for (2): in a group the relay makes **one envelope per recipient device, each with its own id**, and the sender records only one of them, so the envelope id of the reacted message differs from device to device; the client id is the same everywhere. Apps before this change do not send `targetClientMessageId` and still work for messages whose envelope ids happen to match; reactions to group texts sent before the change can still go unmatched. The result updates the local `message_reactions` SQLCipher table. There is no `/v1/messages/reactions` REST endpoint and no SignalR `ReceiveReaction` / hub `SendReaction`.

### Groups on app open (BUG-08)

On every start the client (1) pulls membership for every group from the server, (2) pulls its inbox (group messages, sender keys and key requests are ordinary envelopes that wait on the server while the phone is offline), then (3) for each group only does what is still missing for sender keys: creates its own key if it has none, posts its current key to member devices that have not received that key yet (new member, newly linked device, a post that failed), and asks member devices it holds no key from (at most once a day per device). What was posted / asked is kept per device and group in AsyncStorage (`gdot.sk.share.*`: device ids, key id, times; no secrets). A new own key (rotation) starts a fresh list. A group message that arrives with a key we do not have still triggers an immediate key request (decrypt path). A newly activated linked device still runs the full catch-up once.

### Signed group membership (Phase 3 round 2)

A person receives future group messages only when an existing member's device signing key (DSK) signed them into the group. The statement is a canonical body (`lib/identity/group-membership.ts`, `GroupMembershipCodec.cs`, vector `test-vectors/identity/group-membership-v1.json`):

- `genesis` (epoch 1): the creator, who is an admin, signs the initial member set. Each member is pinned to their current master identity key.
- `add` and `rejoin`: an admin from the previous epoch signs one subject and that subject's current master identity key. `add` of someone who had left reactivates them.
- `remove`: an admin signs the subject.
- `leave`: the member signs their own departure. When they are the last admin and other members remain, the statement must name a successor, who becomes admin (the app picks a member whose safety number this phone verified, else the longest-standing member). The only member may leave without a successor. There is no separate promote or demote: the app has no role-change action.

Each body names the hash of the previous body: hash = SHA-256(`gdot/gm/v1` ‖ body). The P-256 DSK signature is over `gdot/gm-sig/v1` ‖ hash; on the wire a statement is `u32 length ‖ body ‖ 64-byte signature`. The server checks the signature against the signer's device in the device-list version the body cites, AND requires that device to still be active with the same DSK in the signer's newest list (a device removed since cannot keep signing by citing an old version). It also checks the group id, epoch, previous hash, admin rules and that the statement was signed by the calling device, then stores the statement (`group_membership_ops`) and updates `group_members` in one transaction; a multi-member add is one chained batch (epoch N+1 names the hash of epoch N) that applies completely or not at all. It rejects a create, add, remove, or leave that has no valid signature. `GET /v1/groups/{id}/membership` returns the chain. `POST /v1/groups/{id}/membership` is the one-time confirmation for a group that existed before this: an admin signs the subset of current members they accept, and anyone left out is marked left.

Clients do not trust the server's check. On every group sync the phone fetches the chain and verifies each new statement itself: canonical encoding, group id, consecutive epochs, previous hash, admin / genesis / successor rules, and the DSK signature against the signer's device list as verified on this phone (fetched and checked through the MIK chain). Statements that extend a chain this phone already stored also need the signer still active, with the same DSK, in the signer's newest verified list. Verification is all-or-nothing. The verified statements are stored locally (`group_membership_ops`, highest epoch in `group_membership_state`, per-member state and pinned master identity key in `group_member_auth`, SQLCipher migration 022). A served chain that is shorter than the stored one (rollback), differs at an epoch already stored (fork), or fails any check is refused: the phone keeps the last verified members, writes one deduped system line in the group, and never falls back to the server's member list. If the chain cannot be loaded at all, nothing changes either. Membership changes are signed on top of this local verified chain (after a sync), never on top of the server's list; a group with no verified chain yet (created before signing, not confirmed) cannot be changed until an admin confirms it, and the app says so.

A user who appears only in `GET /members` is quarantined, and stays quarantined on every later sync until a valid signed statement admits them: no sender key on any path, no key-request reply, shown as "Unauthorized member" in group info, and a group message from them is stored as one system warning (`Unauthorized member…`), not as their plaintext. In a legacy group with no chain yet, the members this phone already had stay; anyone the server adds later is quarantined the same way. A new linked device of someone already in the signed set is not a new epoch; they receive sender keys only if that device is in the verified device list. A master-identity change does not remove membership. The group shows one deduped system line and withholds that member until the new safety number is accepted. A new device is the existing banner only, with no transcript line.

The setting "Don't send to groups with unverified new members" is off by default. When it is on, this phone does not send in that group and does not share its sender key with a member added after this phone joined whose safety number is not verified, until the user verifies it. This covers every sharing path: the first distribution, key rotation, start-up catch-up, sharing with a new member or a newly linked device, and replies to that member's key requests (refused as `not_reviewed`). Other members who left the setting off still encrypt to that person.

#### Round 2b additions (identity pin, membership heads, notices)

- **Pinned identity check.** Each signed member row pins the member's master identity key (MIK) at the time they were added. On every group sync and on every group message a member sends, the phone compares that pin with the member's current MIK as this phone knows it (the newest MIK in the member's verified device chain, including a pending, not yet accepted change). If they differ, and the user has not accepted that exact key for this member yet, the phone writes one deduped system line ("… identity key is not the one in the signed member list …"), stops giving that member its sender key on every path, and rotates its own sender key so the member cannot read new messages. The pin itself is never rewritten. Accepting the new key (accept the key change, or mark the safety number verified) stores the accepted key per group (`group_member_mik`, SQLCipher migration 023) and shares the current sender key with that member again. A later, different key is flagged again. Group info shows "Identity key changed · messages paused until you check the safety number" for that member.
- **Membership head in group messages.** A phone that has a confirmed, verified chain adds `"gm":{"e":<epoch>,"h":"<base64 SHA-256 statement hash>"}` to structured (JSON) group payloads. The field sits inside the Sender Keys ciphertext and signature, so it is as authentic as the message; older clients ignore unknown keys, and raw-text payloads carry no head. On receipt: if the sender's epoch is higher than ours, the phone refetches the chain once for that epoch; if the server still does not serve it, the phone writes one deduped warning ("The server may be hiding group changes …"). If both are at the same epoch but the statement hashes differ, the same warning is written (diverged lists). A lower epoch from the sender is ignored (they will catch up).
- **First sync of a group.** A phone seeing a chain for the first time verifies each statement against the device-list version it cites, and additionally re-checks the signer device of the last 5 statements against the signer's current verified list. A statement signed by a device its owner has since removed is still accepted (it was valid when signed) but produces one warning line, because the server could be replaying a chain signed by a lost device.
- **Notice ordering.** "X was removed" is sent only after the server accepted the signed removal; if the server call fails, nothing is sent and the screen shows the error. Leaving sends no message of its own (after a leave the server no longer accepts our group sends); the remaining members write "X left the group" themselves from the signed leave statement, once per leave epoch.
- **Test hook.** In the Testing environment only (with `GDOT_TEST_HOOKS=1`), `POST /v1/test-hooks/groups/hide-membership` makes `GET /membership` stop at a given epoch for one viewer, to simulate a withholding server in end-to-end tests.

Remaining limits: the server can still withhold a statement from every member (nobody then reports a newer head), and can withhold service entirely; a phone that has never seen a group trusts the first validly signed chain (beyond the recent-signer check above); a group member can send a false head and cause a warning (heads are authenticated as that member's, not as true); messages sent as raw text carry no head.

### Encrypted backup file (Phase 3 round 3)

A backup is one file the user keeps (share sheet or "keep in this app"); the server never sees it.
Code: lib/backup/*. Settings → Chat backup (app/backup*.tsx); after account recovery the app opens
/backup-restore?fresh=1 (can be skipped).

**File layout** (extension .gdotbk):

    "GDOTBK01" | u32 headerLen | header JSON (canonical) | headerMac (32)
    frame*     : u8 type | u32 len | body
      type 1 chunk : u8 flags | AES-256-GCM(1 MiB plaintext, maybe deflated)
      type 2 footer: AES-256-GCM({n, counts, h, c})   — must be the last bytes of the file

Header fields: format, app, created, acct, kdf{alg:"argon2id", m, t, p, salt(16)}, aead
"aes-256-gcm", chunk 1048576, zip "deflate", id (backup id, 16), np (nonce prefix, 8). acct is
base64url of the first 16 bytes of SHA-256("gdot/backup/acct/v1" ‖ accountId); the raw account id
is only inside the encrypted META record.

**Keys.** master = Argon2id(NFKC-trimmed passphrase, salt, m/t/p). Default m 64 MiB, t 3, p 1.
A reader refuses anything outside floor {m 32 MiB, t 3, p 1} … max {m 256 MiB, t 10, p 4}
(BAD_PARAMS) before deriving. Sub-keys: HKDF-SHA256(master, info "gdot/backup/{header|chunk|
footer|commit}/v1" ‖ id). headerMac = HMAC(k_header, header bytes) — a wrong passphrase fails here.

**Chunks.** nonce = np ‖ u32 index (index 0xFFFFFFFF is reserved for the footer, which also has its
own key). AAD = "gdot/backup/chunk/v1" ‖ SHA-256(header) ‖ u32 index ‖ u8 flags (bit0 compressed,
bit1 last). Each chunk is exactly 1 MiB of plaintext except the last; inflate is bounded to 1 MiB.
Footer: n = chunk count, counts, h = SHA-256 of all plaintext, c = HMAC(k_commit,
"gdot/backup/commit/v1" ‖ hh ‖ u32 n ‖ h). The reader checks chunk order, exactly one "last"
flag on the final chunk, the footer n / h / c, and that nothing follows the footer (TRUNCATED /
CORRUPT otherwise).

**Records.** The plaintext is the Round 1b archive stream (conversations, groups, messages, media,
reactions, receipts, timers) plus extension records 16–31 that only a backup reader accepts:
16 META {acct, dev, at, app}, 17 TRUST (contact pin, strict, cross-signature), 18 DEVLIST (signed
device-list wires), 19 MEMBERSHIP (signed membership ops), 20 ALERT (security-alert history),
21 SETTINGS (theme, chat options, toggles).

**Never exported (D3).** Any message with an expiry row, and any non-system message sent while the
chat's timer was on, together with its media, reactions, receipts and read state.

**Restore.** Pass 1 reads and verifies the whole file without changing anything (header MAC, every
chunk, footer, META account == this account, free space ≥ media bytes + 200 MB). Pass 2 imports with
a journal (tables backup_state, backup_restore_items, migration 024); any error, cancel or crash is
rolled back (automatically on the next unlock). The app PIN is always asked. Rules:
- messages merge by account-wide id (no duplicates); one system line per restored chat
  ("Chat history restored from a backup." + "New messages use a new secure session." on a fresh
  install), on the restoring phone only;
- contact pin: restored only when this phone has none; a different pin keeps the local one and
  raises backup_identity_conflict; a cross-signature is kept only if it verifies with the current
  USK, otherwise it is dropped and backup_verify_again is raised; strict is only switched on;
  ackVersion is never changed on existing rows;
- device lists: only when the local chain is empty and the chain verifies against the pinned MIK;
- membership ops: only when none exist locally and verifyMembershipChain accepts them; otherwise
  skipped (normal group sync fetches them);
- quarantine and MIK-mismatch flags are never cleared; acceptedMik is never restored;
- settings: only if ticked (default on after recovery), only after the import committed; security
  toggles (group-unverified-block) are never turned off.
Wrong passphrase: after 3 failures a local wait of 30 s·2^(n−3), max 15 min. Backup and the 1b
transfer never run at the same time (BUSY).

## SignalR (server → client)

- `EnvelopeAvailable` — `{ envelopeId: string }`
- `PreKeysLow` — `{ remainingCount: number }`

## Local storage

- `gdot.db` via `expo-sqlite` + `useSQLCipher: true`, `PRAGMA key` from KEK
- Composer drafts and profile fields: SQLCipher (`composer_drafts`, `local_profile`) — not AsyncStorage
- **Client crypto:** official native Signal `libsignal` through `modules/gdot-libsignal` (see [LIBSIGNAL.md](./LIBSIGNAL.md)). The TypeScript port `@privacyresearch/libsignal-protocol-typescript` is kept only as a dev/test dependency.
- **Hermes polyfill:** `index.ts` → `lib/polyfills.ts` (`@borewit/text-codec`) — required on iOS/Android for `utf-16le` TextDecoder support
- Pre-key upload: `PUT /v1/devices/{deviceId}/prekeys` on sync start and when replenishing. The first sync start after a fresh registration skips this upload if the registered device still has enough local prekeys and the server has not sent `PreKeysLow`.
- Backup files (Round 3): temporary copies in `cache/gdot-backup-tmp` (wiped on start and when the screen closes); "kept in this app" copies in `document/gdot-backups`. Restore journal in `backup_state` / `backup_restore_items` (migration 024).

## SignalR security note

WebSocket hub connections still carry JWT as `?access_token=` (transport limitation). The API accepts that query param **only** under `/hubs`, then redacts it from the request query before logging. Use TLS, short-lived access tokens, and rotate on suspicion. See [THREAT_MODEL.md](./THREAT_MODEL.md).

## Threat model

See [THREAT_MODEL.md](./THREAT_MODEL.md).

## Running the server

```powershell
cd server
docker compose up -d
dotnet run --project GdotChat.Api
```

Details: [server/README.md](../server/README.md).

## Server Profiles, Native TLS Pinning & Pin Rotation (Phase 3 Round 4)

- **Server profiles:** the app stores a list of server profiles in the keychain (`gdot.profiles.v1`). Each profile records its base URL, display name, server id, pinned SPKI set + backup pins, pin mode (`anchor` or `leaf`), trust mode (`pinned`, `unconfirmed`, `system`, or `dev-http`), rotation sequence, key-transparency public key, login origin, and minimum client version.
- **Per-profile isolation:** the `default` profile keeps legacy storage names (`gdot.db`, legacy keychain/hardware-key aliases, and media folder) so existing installs upgrade without moving secret material. Every additional profile uses its own isolated SQLCipher database, derived DB passphrase (from the single app PIN), keychain namespace, hardware-key aliases, and media directory. Migration `025` (`profile_meta`) binds each database to its `profile_id` and `server_id`.
- **Server metadata endpoint:** `GET /v1/server/info` (behind the `X-Gdot-Client` version gate) returns `serverId`, `name`, `minClientVersion`, `ktPublicKey`, `loginOrigin`, `pinRotations`, and informational `caPins`.
- **Native SPKI certificate pinning (`modules/gdot-tls-pinning`):**
  - Android hooks React Native's `OkHttpClientProvider` (`PinnedTrustManager` extending `X509ExtendedTrustManager`, `PinnedHostnameVerifier`, and `PinnedRedirectInterceptor`) so every HTTPS call and SignalR WebSocket verifies the certificate chain against the profile's SPKI pins without ever falling back to the OS trust store.
  - iOS provides a matching `URLSessionDelegate` / `URLSessionTaskDelegate` implementation (`platformStatus = "unverified"` until tested on physical iPhone hardware).
  - Plain HTTP (e.g. port 5066) is allowed in development builds only.
  - Existing installs without baked-in pins confirm their server's fingerprint once via a bare TLS probe (`TlsProbe`). After a pin mismatch, a new pin can only be accepted by typing or scanning it (never one tap).
- **Offline-signed pin rotation (`gdot/pin-rotation/v1`):** operators sign rotation JSON statements offline with a currently pinned P-256 CA key (`tools/ca/sign-pin-rotation.sh`). The server only serves the signed JSON on `GET /v1/server/info` and never holds a CA private key.
- **Backup format 2 & QR server binding:** encrypted backups bump `format` to `2` with an authenticated header tag `srv = SHA-256("gdot/backup/srv/v1" || serverId)[0..16]` and full `serverId` inside encrypted metadata; format-1 backups restore only on the `default` profile. Device-linking and history-transfer QR codes emit `v2` with an optional server tag (`gdot/qr/srv/v1`) while continuing to read `v1` for the default profile.
- **Operator CA scripts:** `tools/ca/` (`init-ca.sh`, `issue-server-cert.sh`, `sign-pin-rotation.sh`, `print-pin.sh`, `make-test-ca.sh`) and Kestrel `Tls:CertificatePath` / `Tls:KeyPath` / `Tls:CertificatePassword` / `Tls:HttpsPort` configuration.

## Self-Hosted Signed APK Updates & Intranet Background Delivery (Phase 3 Round 5)

- **Version-gate exemptions:** `ClientVersionGateMiddleware` explicitly exempts `GET /v1/updates/*` and `GET /v1/server/info` from `426 Upgrade Required` so outdated clients can always verify server metadata and self-update directly from the server.
- **Server metadata additions:** `GET /v1/server/info` adds `pushFcmConfigured` (default `false`) and `updatesAvailable` (true when `Updates:Directory` exists).
- **Signed update manifest (`gdot/apk-update/v1`):**
  - `GET /v1/updates/manifest?channel=stable` returns `{ "statement": "<canonical JSON string>", "signature": "<base64 Ed25519 signature>" }` with `Cache-Control: no-store`.
  - `statement` fields: `type` (`"gdot/apk-update/v1"`), `channel`, `versionName`, `versionCode`, `minSupportedVersionCode`, `apkSha256`, `apkSizeBytes`, `apkPath` (`/v1/updates/apk/<versionCode>`), `publishedAt`, `releaseNotes`.
  - `GET /v1/updates/apk/{versionCode}` streams the APK with `application/vnd.android.package-archive`, strict positive integer `versionCode` + root-containment checks, `ETag`, and HTTP Range support.
  - Clients verify the Ed25519 signature against the build-time `EXPO_PUBLIC_UPDATE_SIGNING_PUBKEY`, enforce strict anti-rollback (`versionCode > currentVersionCode`), stream-verify SHA-256 into `cacheDir/updates/`, and hand off to Android's package installer via the scoped `${applicationId}.gdot.updateprovider` `FileProvider`.
- **Optional Push & Automatic Intranet Fallback (`lib/push/push-transport.ts`, `modules/gdot-background-sync/`):**
  - `PUT /v1/devices/me/push-token` registers or clears an optional per-device push token (cleared automatically in Direct/Off modes and on sign-out).
  - `POST /v1/push/probe` dispatches a silent, content-free wake/probe tick when `Push:FcmEnabled=true` (strict 4s timeout), or immediately returns `{ fcmConfigured: false, fcmReachable: false, reason: "fcm_not_configured" }` by default (`NoOpPushDispatcher`).
  - Client modes: `auto` (default), `direct` (Intranet / zero Google), `off`. In `auto`, whenever FCM is unconfigured, server->Google fails, or phone->Google times out (8s), the client automatically starts the Android `dataSync` foreground service (`GdotBackgroundSyncService`) keeping a Round-4 TLS-pinned WebSocket to the active server profile, triggers `pullPending()` on switchover, and shows lock-screen-private `"New encrypted message"` notifications (`VISIBILITY_PRIVATE`).


## Sealed Sender & Key Transparency Witnesses (Phase 3 Round 6)

### Sealed Sender (`gdot/sender-cert/v1` & `gdot/sealed-sender/v1`)

- **Sender certificates (`gdot/sender-cert/v1`):** Issued at `GET /v1/sealed/sender-certificate` (authenticated), signed by a dedicated server Ed25519 key (`SealedSender:CertSigningKey`, advertised on `GET /v1/server/info` as `senderCertPublicKey` and pinned per server profile). Certificates bind `(senderUserId, senderDeviceId, senderIdentityKey, expiresAt)` with a 24-hour lifetime.
- **Sealed envelope (`gdot/sealed-sender/v1`):** Outer ephemeral X25519 + HKDF-SHA-256 + AES-256-GCM layer addressed to the recipient device's public identity key, wrapping `(senderCertificate, innerSignalMessageType, innerSignalCiphertext)` padded to fixed size buckets. Existing Signal sessions remain unchanged.
- **Unidentified delivery routes:** `POST /v1/sealed/messages` (1:1, receipts, sender-key distribution, own-device sync) and `POST /v1/sealed/groups/{groupId}/messages` (group fan-out, including the sender's own device so omission does not leak the sender) accept envelopes without a sender JWT and persist `SenderDeviceId = null` with `Sealed = true`.
- **Delivery access keys:** Each device generates a 16-byte random delivery access key, registers only its SHA-256 hash on the server (`PUT /v1/devices/me/delivery-access`), and shares the raw key inside E2EE payloads (`dk` / `gdk`). Policy defaults to `contacts` (access key required) with an opt-in `anyone` mode for message requests; strangers otherwise fall back to identified sends during the dual-accept rollout window.
- **Anonymous attachment uploads:** Clients request a short-lived one-time upload token (`POST /v1/sealed/attachments/upload-token`) and upload chunks anonymously (`POST /v1/sealed/attachments`) so `attachments.SenderDeviceId` stays `null`.

### Key Transparency Witnesses (`gdot/kt-witness/v1`)

- **Cosignature payload:** Ed25519 signature over:
  `"gdot/kt-witness/v1" || serverId(16, RFC 4122) || treeSize(u64 BE) || root(32) || sthIssuedAt(i64 BE) || cosignedAt(i64 BE)`
  (identical to the C2SP cosigned checkpoint model, using GDOT-chat's binary domain-separator convention).
- **Standalone witness (`tools/kt-witness/`):** Verifies the server's STH Ed25519 signature, rejects rollbacks (`treeSize < lastSeen`), verifies RFC 9162 Merkle consistency proofs, rejects split-view conflicts (same `treeSize`, different `root`), persists state + conflict evidence, and emits signed cosignatures.
- **Server endpoints:**
  - `GET /v1/kt/checkpoint` (authenticated): returns `{ head, cosignatures: [{ witnessId, cosignedAt, signatureBase64 }] }`.
  - `POST /v1/witnesses/cosignatures` (cryptographically authenticated by witness Ed25519 signature against `Kt:Witnesses`): verifies and persists cosignatures in `kt_witness_cosignatures`.
  - `GET /v1/kt/public-head` and `GET /v1/kt/public-consistency`: unauthenticated read-only endpoints for standalone witnesses.
  - `GET /v1/kt/inclusion`: includes matching checkpoint cosignatures for the proven tree head.
  - `GET /v1/server/info`: advertises `ktWitnesses` and `ktWitnessQuorum`.
- **Client verification & gossip:** Each `ServerProfile` pins `ktWitnesses` and `ktWitnessQuorum` (`M`); changes require explicit user confirmation. When `M > 0`, `KtVerifier` requires `>= M` distinct fresh cosignatures (within 24h) before adopting a new head, failing closed for new trust decisions while allowing existing chats to continue with a warning. `KtGossipHead` optionally carries `w` (witness cosignatures) inside E2EE payloads.

## Native `libsignal` (Official Rust Core) — PQXDH, Group Sender Keys & Sealed Sender (Phase 3 Round 7)

GDOT-chat `0.4.0` replaces the legacy JavaScript Signal implementation with Signal's official audited Rust core (**`libsignal` 0.109.3**, Option 3 full messaging stack) across **1:1 sessions**, **Group Sender Keys**, and **Sealed Sender**:

- **Runtime architecture:**
  - Production mobile apps (Android/iOS) run `modules/gdot-libsignal/` wrapping `org.signal:libsignal-android:0.109.3` (Android) and `LibSignalClient` (iOS; source written, uncompiled/unverified on this Mac without Xcode).
  - Node / Vitest / Server E2E tests run `NodeLibSignalProvider` backed by `@signalapp/libsignal-client@0.109.3` behind the same `SignalCryptoProvider` interface.
  - All persistent key/session/sender-key storage remains in the encrypted **SQLCipher** database via store callbacks (SQLCipher migration `026` adds `signal_kyber_pre_keys` and `libsignal_sender_keys`).
  - `@privacyresearch/libsignal-protocol-typescript` is removed from all production code paths and `package.json` `dependencies` (enforced by `lib/crypto/no-legacy-signal-in-prod.test.ts`).
- **1:1 PQXDH + Double Ratchet (Protocol Version 4):**
  - Every device generates and uploads **Kyber-1024** post-quantum prekeys (one signed last-resort Kyber prekey + batch of one-time Kyber prekeys) alongside Curve25519 signed/one-time prekeys.
  - Server stores them in `kyber_pre_keys` (EF Core migration `AddKyberPreKeys`) and returns `kyberPreKeyId`, `kyberPreKeyPublic`, and `kyberPreKeySignature` in `GET /v1/users/{userId}/devices/{deviceId}/prekey-bundle`.
  - Identity keys (33-byte `0x05`-prefixed Curve25519), safety numbers, and XEdDSA signatures are byte-for-byte compatible with prior releases — contacts do **not** need to re-verify safety numbers.
- **Clean `0.4.0` Cutover:**
  - Official `libsignal` emits Signal protocol version 4 messages, which are incompatible with legacy v3 clients.
  - App version and server minimum supported version are bumped to `0.4.0` (older clients receive `426 Upgrade Required` and can self-update via Round 5 `/v1/updates/*`).
  - On first launch of `0.4.0`, `lib/session/libsignal-cutover.ts` drops legacy v3 sessions once, uploads fresh Kyber-1024 prekeys, rebuilds sessions with PQXDH, and displays a one-time notice confirming that safety numbers did not change.
- **Group Sender Keys on `libsignal`:**
  - Group message encryption/decryption uses `libsignal`'s audited Rust `SenderKeyDistributionMessage` and `groupEncrypt` / `groupDecrypt`, rotating sender keys on member removal.
- **Sealed Sender on `libsignal`:**
  - Server issues `libsignal`-format `ServerCertificate` + 24-hour `SenderCertificate` protobufs signed with the server's Curve25519 trust root (pinned per server profile as `libSignalTrustRootPublicKey` via `GET /v1/server/info`).
  - Clients wrap 1:1 and group ciphertexts using `libsignal` `UnidentifiedSenderMessageContent` (`sealedSenderEncryptMessage` / `sealedSenderDecryptMessage`), preserving Round 6's nullable `SenderDeviceId`, zero-sender-ID logging, delivery access keys, and anonymous attachment uploads.
- **Offline verification & licensing:** See [`docs/LIBSIGNAL.md`](./LIBSIGNAL.md) and [`THIRD_PARTY_LICENSES.md`](../THIRD_PARTY_LICENSES.md) (AGPL-3.0-only).

## Phone-to-Phone Mesh Fallback (Phase 3 Round 8)

When both the internet and local server are unreachable, GDOT-chat can exchange end-to-end encrypted messages and media over up to five local transports (priority order: **Local Wi-Fi / Hotspot LAN** → **Wi-Fi Direct** (Android) / **MultipeerConnectivity** (iOS) → **Classic Bluetooth RFCOMM** (Android) → **BLE GATT** (Android + iOS CoreBluetooth interop)), with zero Google Play Services:

- **Binary `MeshEnvelope` (52-byte header + outer-encrypted payload):**
  - `version` (1 byte = `1`), `flags` (1 byte: `DIRECT_TEXT`, `GROUP_TEXT`, `DELIVERY_RECEIPT`, `MEDIA_MANIFEST`, `MEDIA_CHUNK`, `MEDIA_ACK`, `GOSSIP_INV`), `hopCount` (1 byte), `maxHops` (1 byte, default `4`), `ttlSeconds` (4 bytes, default `86400`), `createdAt` (8-byte Unix seconds), `envelopeId` (16 random bytes for deduplication), `routingTag` (8 bytes), `powNonce` (8 bytes), followed by outer-encrypted payload bytes.
  - **Hourly rotating routing tags:** `HMAC-SHA256(sharedSecret, "gdot-mesh-tag-v1:" || floor(ts / 3600))[0..8]`, matched across a 3-hour skew window (`[-1h, 0, +1h]`).
  - **Outer encryption:** `AES-256-GCM` keyed via `HKDF-SHA256(sharedSecret, salt=envelopeId, info="gdot-mesh-outer-v1")` with AAD binding `version || flags || envelopeId || routingTag`. Inner payloads remain `libsignal` 1:1 or Group Sender Key ciphertexts.
  - **BLE framing:** 10-byte header (`packetId[4] || chunkIndex[2] || totalChunks[2] || payloadLen[2]`) + trailing IEEE 802.3 `CRC-32`.
- **Unlimited-size resumable media (`lib/mesh/mesh-media-transfer.ts`):**
  - Streams encrypted `.genc` files from/to disk in 64 KiB chunks (`MEDIA_MANIFEST`, `MEDIA_CHUNK`, `MEDIA_ACK`) with per-chunk and whole-file SHA-256 verification and SQLCipher checkpointing (`mesh_media_transfers`).
  - Mid-transfer transport upgrades (e.g., BLE → Classic Bluetooth RFCOMM after user accepts the pairing speed-up prompt) continue from the last acknowledged chunk without restarting.
- **Persistence (SQLCipher migration `027-mesh-relay.ts`):**
  - `mesh_relay_queue`, `mesh_seen_envelopes`, `mesh_media_transfers`, `mesh_settings`, and `messages.delivery_transport` (`'server'` default or `'mesh'`).
  - Inbound mesh messages deduplicate against server delivery by `clientMessageId`.

---

## Round 9 — Server-to-Server Federation

See `docs/FEDERATION.md` for the full federation specification. Key protocol additions:

- **S2S Request Signing (`gdot/s2s-req/v1`):** Ed25519 signature over `(METHOD, PATH_AND_QUERY, SHA256_HEX(BODY), ORIGIN_DOMAIN, DESTINATION_DOMAIN, TIMESTAMP_MS, NONCE)` with +/- 60s clock window and single-use nonce replay cache (`S2SAuthFilter`).
- **Capability-Token Media Proxy (`gdot/fed-att-tok/v1`):** `SHA256(Ed25519_Sign("gdot/fed-att-tok/v1|" || attachmentId))` passed in `X-Gdot-Download-Token` over `GET /v1/federation/attachments/{serverDomain}/{attachmentId}` -> `GET /v1/s2s/attachments/{attachmentId}`.
- **`GroupMembershipCodec` v2:** Additive version byte `2` appends `u16 len || utf8(serverDomain)` to each member entry in `Genesis` and to `Add`/`Rejoin` subjects; version `1` remains byte-for-byte unchanged for local groups.
- **Home-Server Anchored Federated Groups:** `POST /v1/s2s/groups/{groupId}/sync`, `GET /v1/s2s/groups/{groupId}/ops`, and `O(servers)` batched `POST /v1/s2s/groups/{groupId}/messages` with per-item idempotency keys.
- **Client Trust Pinning & KT Policy:** SQLCipher migration `028-federation.ts` stores `federated_server_trust` (anti-downgrade pins on `serverId`, `federationPublicKey`, `ktPublicKey`, `senderCertPublicKey`, `libSignalTrustRootPublicKey`, `ktWitnessQuorum`), enforcing fail-closed KT witness verification when `M > 0` and an explicit warning badge when `M = 0`.

### D-04 S2S mesh relay (Option A+)

When direct delivery to a peer server fails, the home server can wrap the S2S request in a destination-encrypted `RelayEnvelope` and send it through other allow-listed servers (`POST /v1/s2s/relay`, route gossip on `POST /v1/s2s/routes`, signed delivery proof on `POST /v1/s2s/relay/receipt`). Relays see only the destination domain and hop data. Off by default. Details: [FEDERATION.md](FEDERATION.md).

## Security hardening in 0.4.0

- **Native DB-key vault (D-03):** the SQLCipher database key is wrapped by a native hardware-backed key vault (`modules/gdot-hardware-keys`, used by `lib/db/kek-manager.ts`) instead of being kept in JavaScript-accessible storage.
- **PIN handling (P2-20, P2-21):** the legacy PIN-only blob fallback was removed, and PIN-derived keys and SQLCipher key material are handled as raw bytes (not strings) end-to-end.
- **Split-scope tokens (N4-09):** the foreground hub `/hubs/messages` requires `scope:messages`; the locked-background hub `/hubs/notify` only accepts `scope:notify` tokens and only sends content-free `EnvelopeAvailable` pings.
- **Message requests & read receipts (N4-13, N4-14):** messages from strangers arrive as message requests (see delivery access keys above), and 1:1 read receipts are sent as E2EE payloads, never as plaintext server metadata.
