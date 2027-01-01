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
| JWT / refresh tokens | **Split-scope (N4-09 Option 3):** Full session tokens (`accessToken`, `refreshToken`, `accessTokenExpiresAt`, carrying `messages`/`prekeys`/`attachments`/`devices`/`session`/`users`/`groups` scopes) are encrypted with AES-256-GCM under `HKDF-SHA256(K, salt, "gdot/auth-tokens/v1")` and stored only as ciphertext in `expo-secure-store` (`gdot.auth.sealed`, `WHEN_UNLOCKED_THIS_DEVICE_ONLY`); plaintext full tokens are never written to `SecureStore` and are zeroed from memory immediately on lock. A separate narrow-scope `notify` token (`scope: notify` only, excluded from full scopes) is stored in `SecureStore` (`gdot.auth.notify`) so the background WebSocket service can connect to `/hubs/notify` while locked for content-free wake alerts; the server is fail-closed by default (`DefaultPolicy` requires `scope:session`), rejecting `notify` tokens with `403` on all normal REST endpoints and `/hubs/messages`, and logout / device removal / duress wipe revokes both tokens immediately. |
| DB encryption key | **Hardware + PIN (Phase 2 round 2, D3):** the SQLCipher key K (random, never changes) is stored only as an envelope `AES-256-GCM(KEK, K)` with `KEK = HKDF-SHA256(H ‖ P, salt, "gdot/local-kek/v3")` (`lib/db/local-key-envelope.ts`). **P** = Argon2id(PIN) (native OpenSSL via react-native-quick-crypto; 64 MiB, `t=3`, `p=1`, or the 32 MiB floor on phones where 64 MiB takes > 1.6 s; settings bound into the AAD; less than 32 MiB / `t=3` refused; native scrypt only on builds without native Argon2). **H** = 32 random bytes kept only wrapped by a non-exportable hardware key (`gdot.localkey.v1`: Secure Enclave / StrongBox / TEE, unlocked-device-required); a phone without secure hardware uses the software backend and Settings says the protection is weaker. Old PIN-only blobs (scrypt or Argon2id) unlock once more and are replaced by the envelope around the same K on that PIN unlock (no rekey). **Fingerprint shortcut (optional):** a Strong-biometric (`requireAuthentication`) SecureStore copy of **P, never K**; it still needs this phone's H. An old fingerprint copy of K is never read again (the next unlock asks for the PIN once and replaces it). |

## App lock modes

- The app PIN is **required** for everyone (`lib/db/kek-manager.ts`, modes `pin` and `pin_biometric`) and always unwraps the KEK. Min length 8, max 128; letters, digits, and symbols are allowed (`lib/crypto/pin-kek.ts`).
- Fingerprint is an **optional shortcut** that can be turned on or off in Settings; it is never the only factor. Legacy fingerprint-only installs (`biometric_only`, before Phase 1 round 5) must set a PIN right after their next fingerprint unlock, with the same KEK.
- Wrong PINs are slowed down by `lib/crypto/pin-lockout.ts` (Phase 2 round 3): wrong PINs 1–4 → no delay, 5 → 30 s, 6 → 1 min, 7 → 5 min, 8 → 15 min, 9 and later → 1 h. Each attempt is stored as failed before the KDF runs, so killing the app mid-attempt does not skip it (an interrupted attempt gave no answer, so the next one is judged normally). Delays run on the monotonic clock (Android `elapsedRealtime` + boot count, iOS `mach_continuous_time` + boot session id), so changing the date/time does not skip them; after a reboot the remaining delay starts again from the beginning of the new boot (the state is re-anchored each time it is read). Builds without the native clock fall back to the wall clock (time going backwards restarts the delay; moving it forward skips it) until the dev client is rebuilt.
- Attempt limit and wipe (round 3, D4): after N wrong app PINs in a row (default 10; Settings: 5 / 10 / 20; no "off" in the default build) the phone erases itself: KekManager first deletes the DB key envelope, the fingerprint copy and the hardware key that wraps H (offline, instant — from then on the local data cannot be decrypted even if the rest of the wipe is interrupted), then `wipeAfterFailedPins` runs: a DSK-signed self-removal from the account's device list (5 s budget; uses the user id / device id / MIK public key / DSK alias remembered in SecureStore while unlocked, none of them secret), then the destructive sign-out (DB, media, hardware keys, tokens, stores). Offline, every local step still runs and the refresh token is queued for revocation; the device stays in the signed list until removed with the recovery code from another phone. Wrong old PINs in Change PIN count the same way. Contacts see the device-removed alert and group members rotate their sender keys, as for any signed removal.
- Limits of the wrong-PIN defence: the counter, the delays and the limit live in app storage, so an attacker with root (or a modified app) on the unlocked phone can reset them. They stop guessing through the app UI; the real protection against offline guessing is the hardware binding of H (round 2).
- Duress PIN (round 4, D5 = A): a second PIN, set in Settings with the real PIN, that looks like a normal unlock but silently runs the same wipe as the attempt limit (DB key destroyed first, signed self-removal when online, destructive sign-out) and then shows the first-launch screen with no message. One Argon2id pass per attempt (same pin salt and settings as the envelope); the result is checked against the real envelope and the duress verifier `HKDF(H ‖ P, duressSalt, "gdot/duress/v1")`, compared in constant time, both always computed. A duress record always exists once a PIN is set (random salt + tag of the same size when no duress PIN is set), so storage does not show whether one is set — the app cannot show it either. It must differ from the app PIN; it is not counted as a wrong PIN; during a wrong-PIN delay it is refused exactly like the real PIN. Setting it needs an Argon2id envelope (a later scrypt → Argon2id upgrade would change the pin salt).
- Limits of the duress PIN: the fingerprint shortcut never checks it (Settings warns; the shortcut is not forced off); contacts see a device-removed alert when the phone was online; the wipe takes a few seconds longer than a normal unlock when online (the signed self-removal, up to 5 s) while the same "Unlocking…" state shows; message history is lost permanently (no backup in Phase 2); the account remains on the server and comes back with the recovery code; flash wear levelling may leave traces outside SQLCipher `secure_delete`; root access defeats it like the counter.
- Auto-lock (round 5, D6 = Immediately by default): Settings offers Immediately / 30 s / 1 min / 5 min / 15 min for leaving the app (no "never") and an optional foreground idle lock (Off / 2 / 5 / 15 min, default off). Background time is measured on the monotonic clock with the boot id (`lib/session/auto-lock.ts`): a reboot, a clock going backwards or time over the limit locks on return, and changing the system date cannot extend it. JS timers do not run in the background, so the decision is taken when the app comes back; while backgrounded with a timeout above Immediately the chats stay open in memory (the app switcher is covered, below). Idle time counts touches on the app, the keyboard appearing, and typing in the app's text inputs (the composers of 1:1 and group chats and the other in-app fields use the drop-in `components/ui/activity-text-input.tsx`, reported at most once per 5 s by `lib/session/user-activity.ts`); background time counts as idle. A background caused by an OS sheet (fingerprint prompt, pickers) is ignored through the existing suppress counter; a PIN unlock has no sheet, so leaving the app during it is remembered and judged when it finishes (SEC-15), and an unlock that finishes after the app was locked is discarded — in the provider (lock generation) and in `KekManager` (the unwrapped key is cleared and the call fails as cancelled). The settings are stored unencrypted in SecureStore (not secret) and are reset by every wipe.
- Privacy screen (round 5): while the app is not in the foreground an opaque cover hides the chats in the app switcher (setting "Hide content in app switcher", default on). On Android the same moment sets the system FLAG_SECURE (through one shared owner, `lib/identity/screen-capture.ts`, so a recovery screen closing does not clear it and vice versa); "Block screenshots" (default on for Android) keeps it set while the app is open. iOS does not let apps block screenshots; the cover is the only protection there. Not covered: the notification content, accessibility services, a rooted or instrumented phone.
- Offline PIN guessing (round 2): a copy of SecureStore + the database (backup, rooted-phone dump, forensic image) is no longer enough to guess the PIN offline — every guess also needs H, which only this phone's hardware key can unwrap, and only while the phone is unlocked. An attacker must run guesses on the unlocked phone itself, where the lockout delays apply. On software-only phones H sits in OS secure storage, so the older offline-guessing risk remains there (Argon2id at 64 MiB makes each guess expensive; use a long PIN).
- PIN change (`KekManager.changePin`) checks the old PIN under the lockout, then re-wraps only K (same H, same pin salt and KDF settings so a duress PIN stays valid, new KEK salt); the fingerprint copy is renewed (one prompt) or the shortcut is turned off. A new PIN equal to the duress PIN silently voids the duress PIN.
- If the OS invalidates the fingerprint key (fingerprints changed) or the copy is stale, unlock falls back to the PIN (`BIOMETRIC_RESET`) and the shortcut is turned off.
- If H's hardware key is gone (screen lock removed/changed so the OS erased it, or the data was copied to another phone), unlock shows "this phone's secure key is gone" (`DEVICE_KEY_GONE`, not counted as a wrong PIN): the local history cannot be opened; the account is restored with the recovery code or by linking from another device. Destructive sign-out deletes the envelope, the fingerprint copy and the hardware key.
- No downgrade to the old PIN-only blob (round 10 + P2-20): phones from before round 2 stored the DB key under the PIN alone (`gdot.db.kek.pin`, no hardware key). Round 10 added the `gdot.localera.v1` hardware "envelope era" marker (created after the envelope is written; deleted only by destructive sign-out / `deleteAll`) to block downgrade attacks on phones that had already written an envelope. In **P2-20**, the legacy `gdot.db.kek.pin` unlock fallback was removed completely from `KekManager`: the app only ever unlocks from the hardware-bound envelope (`gdot.db.key.env`). A missing envelope with a `gdot.db.kek.pin` blob is now unconditionally refused with the "this phone's secure key is gone" screen (`DEVICE_KEY_GONE`, detail `ENVELOPE_ERA` when `gdot.localera.v1` is present or `LEGACY_PIN_BLOB` when it is absent — including on software-only phones or storage copied to another phone), before the PIN is checked, without touching the wrong-PIN counter, and without writing anything. `writeEnvelope()` and `wipeKek()` still delete any leftover `gdot.db.kek.pin` key on sign-out or wipe.
- Minimum KDF settings (round 10): stored KDF settings are checked when an envelope or PIN blob is read, before any KDF runs. Argon2id: at least 32 MiB, t=3, p=1, 32-byte output, at most 256 MiB / t=10 / p=4. scrypt: at least N=2^15, r=8, p=1, 32-byte output, a power-of-two N, at most N=2^18 / r=16 / p=4 and 256 MiB (128·N·r). A value outside the range is refused as corrupt (not counted as a wrong PIN). The settings are also bound into the envelope's AAD, so lowering them in storage makes the envelope fail to open instead of weakening it; the floor additionally stops the app from ever running, or re-sealing with, a setting weaker than it ever wrote.
- Limits (updated D-03 / SEC-09 Phase 2): on hardware-backed Android/iOS builds with the updated native module, `LocalKeyEnvelope` seal/unwrap/rewrap, duress verification, `AuthStore` token sealing/unsealing, and per-profile SQLCipher key derivation all execute strictly inside `modules/gdot-hardware-keys` (`GdotNativeKeyVault`), and `expo-sqlite` fetches the derived profile key as a raw SQLCipher key (`x'<64 hex>'`, so no PBKDF2 is spent on an already-random 256-bit key) straight from `GdotNativeKeyVaultBridge` into `exsqlite3_key_v2`, with Argon2id computed by the shared C implementation in `modules/gdot-hardware-keys/common/`, — `H`, `P`, and `K` never touch the Hermes JS heap (vault entries and temporary native buffers are zeroed with `Arrays.fill(0)` / `memset_s`). Legacy `biometric_only` installs fail closed (`none`). Residual boundaries: SQLCipher keeps its active key in native C memory while the DB is open, numeric PIN bytes briefly cross the keypad-to-native call (zeroed immediately in `finally`/`defer`), and users who opt into the alphanumeric passphrase toggle use the OS keyboard.
- Not in round 2: the JWT/refresh tokens are still SecureStore-only (SEC-19, planned separately).

## Disappearing messages (Phase 2 round 6)

- **What it protects against:** someone who gets into a phone (or its database) later, after the
  timer ran out. It is a per-chat setting, the same for 1:1 chats and groups: Off (default), 5 min,
  1 h, 8 h, 1 day, 1 week, 4 weeks. In a group only admins can change it.
- **How the timer travels:** a timer change is an end-to-end encrypted control message
  (`t:"timer"`, with a revision number; the highest revision wins, ties broken by device id), and
  every text, voice/video note and reaction carries its own timer stamp inside the ciphertext. A
  message keeps the timer it was sent with. A device that missed the change (a late group joiner,
  a reinstall) takes the timer from the stamp. The server learns nothing new: the stamp and the
  control message are ordinary ciphertext (a few bytes larger).
- **When the clock starts:** for messages you send, when they are sent; for messages you receive,
  when they are first shown on screen. Unread received messages go after 4 weeks at the latest.
- **What is removed, and how:** the message row, its attachment files and attachment row,
  reactions, outbox and pending sends, cached media, group receipts, and the conversation preview
  is refreshed. A small tombstone (envelope id / client id only, no content) is kept for 8 days so
  a redelivered copy is not shown again. The order is crash-safe: the expiry record is deleted
  last, so an interrupted purge is finished on the next run. The SQLCipher WAL is checkpointed
  afterwards so deleted pages are not left in the log.
- **When it runs:** when sync starts after every unlock and every ≤60 s while the app is
  open. JS does not run in the background, so a phone that stays closed removes expired messages
  the next time it is opened; there is no guarantee on iOS/Android while the app is in the
  background or not running.
- **Limits (said in the app):** it does not stop the people you talk to from taking screenshots,
  photos of the screen or copying text; a modified client can ignore the timer. Since Phase 3
  round 1 reading a message on one of your devices starts its clock on your other devices from
  the real read time (when they get the read notice; a device that stays offline still falls back
  to the 4-week cap). The server's own envelope retention (`Relay:EnvelopeTtlDays`, 7 days for undelivered
  envelopes) is separate and unchanged.

## Own-device sync (Phase 3 round 1)

- **What it does:** messages, media and reactions you send on one device, and what you read, show
  on your other devices of the same account. See PROTOCOL.md "Own-device sync".
- **Who can send sync messages:** only your own devices that are ACTIVE in your verified,
  MIK-pinned device list, over the end-to-end encrypted 1:1 channel, and never the receiving device
  itself. A contact, a group member, a pending or removed device, or the server cannot make a
  message appear as "sent by you" or mark your messages read: such payloads are dropped.
- **What the server learns:** the relay already saw our devices receive a copy of each 1:1 message
  we send (same as before). Read notices are new envelopes to our own devices; to keep the server
  from learning *when* and *how much* you read, they are sent after a random delay of up to 30 s,
  batched (≤ 64 per envelope) and padded to fixed sizes. It can still see that some read activity
  happened within that window. Receipts are no longer copied to our own devices (less traffic).
- **Media:** 1:1 media is now kept on the relay until your other devices have downloaded it too
  (or the 7-day TTL ends), so a blob may stay up to 7 days if one of your devices stays offline.
  It is still end-to-end encrypted; the relay never has the key.
- **Limits:** history from before a device was linked is not copied (planned: Round 1b, opt-in,
  phone-to-phone). Drafts, deletions, contacts, profile and settings are not synced. A device
  that stays offline catches up from the server queue (up to the server's envelope TTL). An
  older app version on one of your devices does not understand the new sync payloads, so every
  device should run the new version.

## Chat-history transfer (Phase 3 round 1b)

- **What the server sees:** that two devices of one account exchanged N encrypted blobs of given
  sizes and when. Never keys, messages, media or chat names. Blobs are deleted as soon as the
  receiving device confirms them, and after 24 h at most.
- **Who can start it:** only from an ACTIVE device to another ACTIVE device of the same account
  (checked by both phones against the signed device list and again by the server). A pending
  device gets nothing until it is active.
- **Why the QR:** the receiving phone shows a fresh one-time QR (10 min) with an ephemeral key and a
  32-byte secret. The secret is mixed into the key and an HMAC proof, so a stolen account session
  or a malicious server that cannot see the screen cannot start or read a transfer, and a
  man-in-the-middle on the key exchange fails. The QR secret and ephemeral key are wiped after use,
  on expiry and when the screen closes.
- **Why the PIN:** the sending phone asks for the app PIN (wrong PINs count toward the lockout;
  the duress PIN wipes as usual), so someone holding an unlocked old phone briefly cannot
  silently copy everything to their own linked device.
- **Integrity:** every chunk is AEAD-bound to the transfer, segment and position; every segment
  has a digest the receiver acks; the final list is signed by the sender's device key. Missing,
  reordered, replayed or altered segments fail the transfer, which rolls back everything imported.
- **Limits:** no keep-awake while transferring (screen lock pauses; it resumes after unlock). The
  free-space check is an estimate. Media the old phone never downloaded is sent as a descriptor
  only (downloadable later only if the sender's relay copy still exists). The relay can delay or
  drop blobs (availability, not confidentiality).

### Follow-ups (Dec 16, 2026)

- **Screen stays on while copying:** only while a transfer runs and the progress screen is in front.
  Someone picking up the phone then sees only progress (counts and sizes), not chats. Leaving that
  screen while copying needs the app PIN. The power button, device lock and app lock still lock the
  app as before (database closed, keys wiped from memory, lock screen), and locking releases
  keep-awake.
- **Media fetched before copying:** the old phone downloads media it never opened from the relay,
  with its own access, exactly as if the user had tapped download (the relay sees a normal
  download). It stays encrypted at rest and is copied and checked like other media. Media the
  server no longer has is marked "no longer available" on the new phone.

## Encrypted backup file (Phase 3 round 3)

**Protects:** chats, chosen media, contacts with their trust state, device lists, signed group
membership, security-alert history and settings, in a file the user stores anywhere (share sheet
or in the app). Confidentiality and integrity rest on the passphrase only (Argon2id ≥ 32 MiB / t 3
enforced on read, AES-256-GCM per 1 MiB chunk, header MAC, footer commitment). Reordering, cutting,
appending, swapping chunks between files or editing the header is detected; nothing is changed
until the whole file verified, and a failed / cancelled / killed restore is rolled back.

**A restore can't weaken trust:** pins are never replaced, a stale cross-signature is not accepted
(contact shows "verify again"), strict mode only goes on, device lists and membership chains are
only taken when nothing exists locally and they verify, quarantine and mismatch flags stay, the
security toggle stays on. A backup of another account is refused.

**Not protected / known limits:**
- An attacker with the file can guess passphrases offline; the wait after wrong tries only slows
  guessing inside the app. That is why weak passphrases are refused, fair ones need confirmation,
  and a 6-word generated passphrase (~62 bits) is offered.
- The header shows, without the passphrase: that it is a gdot backup, the creation time, the app
  name, a 16-byte account tag (lets someone who knows an account id link a file to it) and the KDF
  settings. Chunk ciphertext sizes show roughly how compressible the content is; the file size
  shows roughly how much was backed up.
- A forgotten passphrase cannot be reset by anyone.
- Where the user puts the file (cloud, chat, e-mail) is outside the app's control; the temporary
  copy is wiped when the screen closes and on app start.
- Disappearing messages are never included, so they cannot be restored.
- Old sessions are not restored: after a fresh-install restore new messages use new sessions.
- AES-GCM runs in JavaScript (noble); large backups are slow on phones (see real-phone checks).

## Media metadata (Phase 2 round 7)

- **What it protects against:** a recipient (or anyone who later gets a received file) learning
  where and when a voice or video note was recorded and on which phone, from metadata the
  recorder wrote into the file (GPS `©xyz` / ISO 6709 location, make/model, OS version,
  capture dates, XMP, timed location tracks, data appended after the file).
- **How:** before anything is stored as an outgoing attachment, uploaded or encrypted, every
  file goes through `lib/media/sanitize` (the same call for 1:1, group and resumed uploads):
  - MP4 / M4A / QuickTime (voice and video notes): box-level rewrite without re-encoding — keep
    only `ftyp`, `moov`, `mdat`; drop `udta`, `meta`, `uuid`, `free`/`skip`/`wide` at every level;
    set creation/modification times in `mvhd`/`tkhd`/`mdhd` to 0; drop tracks other than audio
    and video and zero their sample bytes; drop bytes after the last box; fix chunk offsets.
  - JPEG / PNG / WebP (ready for when image sending exists; the app has none in Phase 2):
    lossless removal of EXIF/GPS, XMP, IPTC, MakerNotes, sender ICC, comments, thumbnails, text chunks
    and data after the end of the image (motion-photo videos).
  - Then an independent audit walks the result and refuses it if anything is left.
- **Fail closed (D9):** if stripping or the audit fails, nothing is stored, uploaded or sent, the
  recording is deleted and the chat shows "Could not remove location and device info — not
  sent." A resumed upload re-strips the source (the result is deterministic) and is marked failed
  instead of uploading if it no longer matches.
- **What the server sees:** unchanged — the recipient or group and the (stripped) size. The
  descriptor inside the E2EE message has no file name, caption or capture time.
- **Container & bitstream metadata (FEAT-10, Option 3):**
  - MP4 `hdlr` handler name strings (`mdia/hdlr`, `minf/hdlr`, etc.) and 32-byte visual `stsd`
    `compressorname` strings are zero-filled in place and verified by `audit-mp4.ts`.
  - H.264 (AVC) and HEVC SEI `user_data_unregistered` (payload type 5, where encoders such as
    `x264` or `Lavc` embed version strings) are stripped completely from `avcC`/`hvcC` and video
    samples in `mdat` while preserving non-type-5 SEI messages (HDR mastering display, content
    light level, timing, recovery point) and rebuilding `mdat`, `stsz`, and `stco`/`co64`
    offsets; `audit-mp4.ts` verifies none remain (fail closed).
  - Rotated JPEGs (EXIF orientation ≠ 1) sent as files are automatically re-encoded at full
    resolution (baking orientation into pixels while preserving Display P3 via `P2-04`) and then
    run through the lossless strip + audit, never falling back to unsanitized EXIF/GPS;
    non-rotated JPEGs sent as files stay strictly lossless. Direct `stripImage()` on a rotated
    JPEG still fails closed.
- **Limits:** other audio/video bitstream quirks outside H.264/HEVC SEI type 5 (e.g., audio
  encoder padding/delay patterns) are untouched since we do not transcode. Real-phone recordings
  (Android and iPhone) should still be spot-checked with exiftool/ffprobe after receiving.
- **Colour profiles (P2-04, Option 3):** the sender's ICC bytes never survive. The incoming
  profile (JPEG APP2 `ICC_PROFILE`, reassembled from all pieces and capped at 256 KB; PNG `iCCP`,
  inflated with a 256 KB cap so zip bombs fail safely, or PNG `cICP`; WebP `ICCP`) is only
  classified by its primaries (`lib/media/sanitize/icc.ts`, bounds-checked, never throws).
  - Display P3 (within ±0.015 of the Bradford-adapted P3 primaries, or `cICP` 12/13/0/1): replaced
    by ONE canonical 512-byte ICC v4.3 Display P3 profile of our own (`CANONICAL_DISPLAY_P3_ICC`:
    zeroed date, platform, vendor, model, creator and profile ID; generic "Display P3" / "Public
    Domain" text; sRGB `para` curve). JPEG: one APP2 after APP0; PNG: one deterministic `iCCP`
    right after IHDR, with `sRGB`/`gAMA`/`cHRM`/`cICP` removed; WebP: `ICCP` after `VP8X` with flag
    0x20 set. Checked with macOS ColorSync to render identically to the system Display P3.
  - sRGB, other or malformed profiles: dropped (untagged = sRGB).
  - Other wide-gamut photos (Adobe RGB, ProPhoto, BT.2020, custom): converted to sRGB pixels when
    re-encoded (`patches/expo-image-manipulator+58.0.16.patch`: Android redraws non-sRGB/non-P3
    bitmaps into an sRGB `ARGB_8888` bitmap on API 26+; iOS redraws non-sRGB/non-P3 RGB images in
    an sRGB `CGContext`). Files sent as-is in such spaces still lose their profile and look duller.
  - The audit accepts an ICC profile only if it equals the canonical one byte-for-byte (one copy;
    PNG never together with `sRGB`/`cICP`; WebP flag 0x20 must match the chunk).

## USK replaced on removal (Phase 2 round 8)

- **What it protects against:** a removed (lost, stolen, sold) device keeping the account's user
  signing key (USK). With the old USK it could read the sealed device names in every later list
  and sign "verified contact" cross-signatures our other devices would trust.
- **How:** removing a device with the recovery code (Devices → Remove) publishes, in the same
  MIK-signed list, a new USK certified by the MIK, with every remaining device name re-sealed
  under it. The server's and the client's list validator (shared test vectors) refuse a USK
  change that is not MIK-signed, whose certificate is not by the account's MIK, or that keeps a
  name sealed under the old USK. The removing phone stores the new USK, re-signs its contact
  cross-signatures and sends the new USK end-to-end encrypted to the remaining active devices.
- **Offline devices (D12):** the removal never waits. A device that was away sees that its USK
  no longer matches the verified list, shows names as "hidden until synced", and asks its other
  devices; it accepts a seed only if it matches the MIK-certified key in the verified list and
  comes from an active own device of the account. It never hands out or seals names with its old
  USK. Once it has the new key it re-signs its own cross-signatures, broadcasts them to the
  account's other active devices, and asks for any it missed (P2-11).
- **What stays the same:** messages (Signal sessions and group sender keys are not tied to the
  USK; group sender keys already rotate on every removal); safety numbers (based on the MIK).
- **Standalone rotation (P2-06):** you can also replace the USK anytime without removing a device
  from **Devices → Rotate account key (USK)** using your 24-word recovery code. The same MIK-only
  rule applies (same device list, `removed = []`, fresh MIK-certified `uskPublic`, every device
  name re-sealed under the new seed), and your 24-word recovery code itself never changes.
- **Limits:** rotation or removal from a device that is itself stale clears existing device names
  (Devices warns before continuing, and any device can be renamed afterward from **Devices → Rename**
  once the phone holds the current USK — DSK-signed, no recovery code needed); an honest removed
  device clears its locally cached own `device_lists` rows and drops cached device names from the
  Devices screen as soon as it reconnects and observes its removal (P2-10), though as a physical
  limit an offline or copied device still retains whatever it previously decrypted. (P2-09: before
  submitting a MIK-signed USK rotation, the
  hardware-wrapped new USK is staged in a write-ahead `pending_usk` slot without overwriting the
  active USK, so a crash or dropped response between server accept and local save automatically
  promotes the staged key and re-syncs contacts/devices on the next verified sync.)

## Device approval policies (Phase 2 round 9)

- **What it protects against:** someone who holds ONE of your unlocked phones (or a stolen,
  PIN-known phone) adding their own device in 48 hours, or removing your other devices, without
  your recovery code. Also a malicious server serving a list that skips these rules.
- **How:** the rules are part of the signed device list, so the server, your devices and your
  contacts all enforce the same ones (shared vectors, same validator in TypeScript and C#). You
  choose: a longer waiting time (24–168 h), "new devices need two of my devices" (no waiting-time
  add at all), and optionally "two devices can remove a third". The previous list's rules apply to
  the next version; one device can only make the rules stricter, the recovery code is needed to
  loosen them. Contacts get an info notice when you make them stricter and a warning when you
  loosen them.
- **Defaults:** unchanged behaviour (48 h wait, one device may start a waiting-time add, removal
  only with the recovery code). Removal by two devices is off until you turn it on (with the
  recovery code, because it is a loosening).
- **Limits:** an attacker with the recovery code is not stopped by any policy; two compromised
  devices defeat "two devices" modes; removal by two devices and logout still do not replace the
  USK (preserving the MIK-only root of trust), so after a two-device removal you can run
  standalone MIK-signed USK rotation anytime from **Devices → Rotate account key (USK)** with
  your 24-word recovery code (your 24-word code stays the same); it cannot remove a device that
  approved another still-listed device or take part in its own removal (so it needs at least 3
  active devices: two co-signers other than the target — `REMOVAL_REMOVES_SIGNER` — and the target
  must not be the endorser of a still-listed device — `ENDORSED_OTHERS`). P2-12: the client checks
  both rules upfront with the same pure helper (`removalByDevicesEligibility`) that
  `startRemovalCosign` uses; when blocked, the remove dialog hides "Remove with another device
  instead", explains why, and points to the 24-word recovery code (which also replaces the USK); P2-13: incoming two-device removal requests are persisted in SQLCipher across locks/restarts (pruned automatically after the 5-minute freshness window matching the server's `MaxIssuedAtSkewSeconds`), trigger a privacy-safe local notification (generic text, no device names on lock screen) and an in-app banner on Chats, and are still never sent through the server in plaintext; P2-14: own-account (**Devices → Device approval rules**) and contact (**Safety number**) rule-change histories are derived directly from the locally cached, cryptographically verified signed `device_lists` chain with no server or database schema changes — showing direction (Stricter/Looser), exact before → after field diffs, timestamps, and verified signers (Recovery code vs Device, with device names omitted on the contact side); apps older than 0.4.0 are refused
  (P2-07: the server refuses to start with `Client:MinVersion` below 0.4.0; unknown `gdot.*` control
  envelopes from newer apps are dropped silently instead of shown as chat text; each device's last
  reported app version is visible only on its owner's Devices screen, which flags outdated devices).
  See the round-9 entry in the TODO list.

## Out of scope (MVP)

- Live calls
- Web client / SQLCipher on web
- Server-side message or media decryption
- Hiding IP addresses and who talks to whom. The server still sees client IP addresses; there is no built-in Tor, and Privacy Pass is not implemented (future work only). This is a long-term goal.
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
- **Phase 2:** multi-party approval policies.

## Known limitations

- **Crypto implementation:** Signal Protocol runs in Signal's official native `libsignal` (Rust core) through `modules/gdot-libsignal` on Android and iOS. The TypeScript port `@privacyresearch/libsignal-protocol-typescript` remains only as a dev/test dependency.
- **Hermes TextDecoder:** iOS/Android load `lib/polyfills.ts` (`@borewit/text-codec`) at startup. The polyfill supplies missing encodings (`utf-16le`, `latin1`); it does not replace ratchet/curve math.
- **Licensing:** official `libsignal` is AGPL-3.0-only; the dev-only TS port is GPL-3.0-only. See [../THIRD_PARTY_LICENSES.md](../THIRD_PARTY_LICENSES.md).
- **SignalR JWT (WebSockets):** browsers/RN cannot set Authorization on the WS handshake, so the client still sends `access_token` as a query param. The server accepts it **only** on `/hubs/*` and strips it from the query string before request logging. Non-WS transports should use the Authorization header via `accessTokenFactory`.
- **Group membership (Phase 3 round 2):** the server can still copy a ciphertext to any device, and that copy is unreadable without the sender key. Honest clients give a sender key only to users in the signed membership chain, and each phone verifies that chain itself (signatures against its own verified device lists, hash chain, admin rules; domain labels `gdot/gm/v1` and `gdot/gm-sig/v1`). A user the server inserts with no member signature is quarantined on every sync: their messages show as one "Unauthorized member" warning and are not treated as normal group messages. The server cannot roll a phone back to an older member list or show it a different history (fork): the phone keeps the last chain it verified and shows a warning. A device removed from its account's list cannot sign membership changes any more, even by citing an older list version. Limits: a phone that has never seen a group trusts the first validly signed chain it receives (history is checked against the device-list versions it cites); a server can withhold new statements (freeze a phone on an older, valid state) or refuse service, but cannot forge one. A stolen non-admin cannot sign an add. A stolen admin can sign an add; every upgraded member sees a system line and that person's verification state. That add is not silent. With the default setting, other members still encrypt to the new person. The opt-in setting blocks only the phone that turned it on, until that user reviews each unverified newcomer. Groups from before this change are confirmed once by an admin; unverified people on that screen start unchecked. There is no promote/demote operation.
- **Identity key change:** when a contact’s identity key changes, the client stores the new key as untrusted (`key_changed`), blocks sending until the user accepts (ChatRoom banner → safety number / accept), and still decrypts inbound so the user can see new-key messages while deciding. In a group the same change adds one system line and withholds that member until the user accepts. Round 2b makes this explicit against the signed member list: each signed member row pins the member's master identity key; on every sync and every group message from that member the phone compares the pin with the member's current key, and on a mismatch writes one deduped line, stops sharing its sender key with that member and rotates it. Accepting the new key (or verifying the safety number) is recorded per group without changing the signed pin, and a later different key is flagged again.
- **Withheld membership changes (round 2b):** group messages carry the sender's membership head (epoch and statement hash) inside the encrypted, signed payload. A phone that sees a higher epoch refetches; if the server still hides it, or a member at the same epoch has a different statement, the phone shows one warning that the server may be hiding group changes. On the first sync of a group, statements among the last 5 that were signed by a device its owner has since removed are flagged. Limits: a server that withholds a statement from every member, or refuses service, is not detected this way; a fresh phone still trusts the first validly signed chain; a member can send a false head and cause a (harmless) warning; raw-text payloads carry no head. "Removed" notices are sent only after the server accepted the removal, and "left" lines are written by the remaining members from the signed leave, so a failed server call never produces a false notice.
- **Group message ids (round 9 flake fix):** in a group the relay makes one envelope per recipient device, each with its own id, and the sender stores only one. Reactions and "don't show again" tombstones therefore use the sender's stable client id, which group texts carry since that fix. Group texts sent before it have no client id: reactions and read receipts for those can fail to match on some devices (messages still arrive and decrypt normally).
- **Real-phone testing:** the Phase 2 features that depend on hardware (StrongBox/TEE/Secure Enclave, native Argon2id, wipe, duress, auto-lock, disappearing in the background, metadata of real recordings) are covered by tests with stubs only; the device test plan is in the Phase 2 device-test report and had not been run when this was written. iOS is untested (no iPhone).
- **Unknown senders**: inbound envelopes from devices without a local conversation are skipped until the user adds a contact.

- **Server profiles & native TLS pinning (Phase 3 round 4):** pinned profiles verify the server's certificate chain natively against the profile's SPKI pins (`anchor` mode pins an intermediate CA + backup intermediate CA while keeping the root CA offline or on a hardware token; `leaf` mode is opt-in for public-CA servers with a renewal warning) with **no fallback to the OS trust store**. This protects against rogue/compelled public CAs, state-level interception certificates installed in the OS trust store, cross-host or HTTP-downgrade redirects from pinned hosts, accidental cross-server data mixing, and restoring a backup into the wrong server's account. Limits: pinning protects transport only (a malicious server still sees metadata until sealed sender in Round 6); a stolen intermediate key allows impersonation until rotated out; if both pinned keys are lost, manual pin re-entry is required; inactive profiles do not receive background messages in this round; iOS native pinning is built and wired cleanly but unverified on physical hardware; real-phone Android verification requires rebuilding the dev client.

- **Intranet mode, self-hosted signed updates & background delivery (Phase 3 round 5):**
  - **Zero hard foreign dependencies:** static outbound-audit tests (`lib/intranet/outbound-audit.test.ts`) enforce zero hardcoded external runtime URLs, crash/analytics SDKs, remote fonts, or cloud update hooks, `android:allowBackup="false"`, and external release keystore signing.
  - **Update integrity & anti-rollback:** update manifests are signed offline with an Ed25519 key kept outside the repository (`tools/updates/`). Even a compromised server cannot forge an update, tamper with an APK (streaming SHA-256 verification deletes tampered files immediately), or trick phones into downgrading to an older vulnerable build (`versionCode` anti-rollback + Android release-keystore signature continuity).
  - **Lock-screen privacy in background mode:** the Android `dataSync` foreground service (`modules/gdot-background-sync/`) reuses Round 4's `PinnedOkHttp` trust manager (no OS trust-store fallback) and posts strictly generic `"New encrypted message"` notifications (`VISIBILITY_PRIVATE`) without ever accessing the PIN-locked SQLCipher database or disclosing sender/group/body.
  - **Optional FCM privacy & fallback:** the server defaults to `NoOpPushDispatcher` (zero outbound calls). Even when an operator enables `FcmPushDispatcher`, only content-free wake/probe ticks are sent (never sender, recipient name, or ciphertext), and any server->Google or phone->Google block triggers automatic fallback to the direct foreground-service WebSocket.

## Verification tests

See E2EE plan §8: T1–T4, T6 (server integration tests + two-device manual T2).


## Metadata Protection & Split-View Defense (Phase 3 Round 6)

### Sealed Sender (Part 6a)

- **What Sealed Sender hides from the server:** On `POST /v1/sealed/messages`, `POST /v1/sealed/groups/{groupId}/messages`, and anonymous attachment uploads, the server does not receive a sender JWT, stores `SenderDeviceId = null`, and emits zero sender identifiers in server logs. Group fan-out includes the sender's own device (which drops its own copy locally) and encrypts each recipient envelope with a fresh ephemeral key so copies cannot be correlated.
- **What Sealed Sender does NOT hide (honest limitations):**
  - The server still learns the **recipient** device/user, message timestamp, padded envelope bucket size, and (for group sends) the `groupId` and membership graph.
  - The server sees the sender's **network IP address** at the transport layer unless the user routes traffic through a VPN/Tor/proxy.
  - During the backward-compatible dual-accept window, strangers messaging a `contacts`-only recipient fall back to identified sends.

### Key Transparency Witnesses (Part 6b)

- **Split-view defense:** Independent witnesses (`tools/kt-witness/`) verify STH signatures and RFC 9162 consistency proofs before cosigning (`gdot/kt-witness/v1`). A compromised server cannot show a targeted user a forked key log without also compromising at least `M` independent witnesses.
- **Fail-closed new trust:** When `M > 0` and witness quorum fails or cosignatures are stale (> 24h), the client refuses to adopt the unwitnessed head, displays a warning, keeps existing verified chats working, and **blocks new trust decisions** (new contacts and newly added devices) until witnesses confirm the log.
- **Intranet `M = 0` trade-off:** Single-operator LAN/intranet servers may explicitly set `M = 0` ("no independent witnesses"). This is clearly labeled in Settings and Server Detail; in `M = 0` mode, split-view detection relies solely on peer E2EE head gossip.

## Native `libsignal` & Post-Quantum Key Agreement (Phase 3 Round 7)

### Mitigated Threats

- **Harvest-now, decrypt-later (post-quantum confidentiality):** 1:1 session establishment now uses Signal's **PQXDH** (combining Curve25519 X3DH with **Kyber-1024** KEM). An adversary recording encrypted traffic today cannot retroactively decrypt past 1:1 sessions even with a future cryptographically relevant quantum computer.
- **JS memory exposure & custom messaging crypto risk:** All 1:1 Double Ratchet, Group Sender Keys, and Sealed Sender cryptographic operations now execute inside Signal's audited, constant-time Rust core (`libsignal` 0.109.3) with explicit memory zeroization, eliminating custom TypeScript messaging crypto and Hermes GC key-copy retention for active ratchet math.
- **Supply-chain tampering of native binaries:** Android builds enforce pinned SHA-256 verification of `org.signal:libsignal-android:0.109.3` and `org.signal:libsignal-client:0.109.3` in both Gradle (`verifyLibSignalChecksums` wired to `preBuild`) and `tools/build/verify-libsignal-hashes.sh`.

### Residual Risks & Honest Limitations

- **Identity & authentication signatures remain classical:** PQXDH protects session key agreement against future quantum decryption, while long-term identity authentication (XEdDSA) and server/KT signatures (Ed25519) remain classical until upstream `libsignal` standardizes post-quantum signatures.
- **SQLCipher callback boundary:** Persistent key/session blobs cross the JS/native bridge as serialized records encrypted at rest in SQLCipher; runtime compromise of the app process still exposes decrypted messages and keys in memory.
- **iOS native module status:** The Swift native module (`modules/gdot-libsignal/ios/`) is written against `LibSignalClient`, but has not been compiled or verified on physical iOS hardware because this build machine has no Xcode/CocoaPods.

## Phone-to-Phone Mesh Fallback (Phase 3 Round 8)

### Mitigated Threats

- **Total network / server blackout:** Existing contacts and groups with established `libsignal` sessions can continue exchanging E2EE text, delivery receipts, and unlimited-size resumable encrypted media over Local Wi-Fi / Hotspot LAN, Wi-Fi Direct, Classic Bluetooth, or BLE without internet or server connectivity.
- **Relay metadata leakage:** Intermediate phones see only opaque outer-encrypted `MeshEnvelope` blobs with 8-byte hourly rotating routing tags and cannot identify the sender, recipient, group, or link packets across hours.
- **Mesh flooding, loops & storage exhaustion:** Enforced via hashcash Proof-of-Work (`DEFAULT_POW_DIFFICULTY_BITS = 12`), per-peer sliding-window rate limits, `mesh_seen_envelopes` deduplication, 4-hop / 24h TTL caps, and FIFO relay storage caps that **never evict the user's own outgoing messages** (`is_own = 1`).

### Residual Risks & Honest Limitations

- **Local radio visibility:** When Mesh radios are active, nearby Bluetooth/Wi-Fi scanners can detect that a GDOT-chat device is physically nearby (though not who the user is). Mitigation: Mesh is **OFF by default** behind an explicit radio-visibility warning, and defaults to **Auto-Fallback** (radios stay completely off while the server is reachable).
- **AP Client Isolation:** Public or hotel Wi-Fi routers with client isolation enabled block peer-to-peer LAN traffic (home Wi-Fi and phone hotspots do not).
- **Existing sessions only:** Mesh does not perform offline new-contact key exchange; peers must already have an established 1:1 or group session.
- **iOS platform radio limits:** iOS supports the full Apple-permitted maximum — **Local Wi-Fi / Hotspot LAN** (`Network.framework`), **MultipeerConnectivity** (`MCSession` with `.required` encryption for iOS ↔ iOS P2P Wi-Fi/BLE), and **CoreBluetooth BLE GATT** (interoperable with Android's BLE transport, with `bluetooth-central`/`bluetooth-peripheral` background modes) — all with unlimited disk-streamed media. Apple blocks Wi-Fi Direct (`WifiP2p`) and non-MFi Classic Bluetooth RFCOMM on iOS, and throttles background BLE advertising compared to Android's foreground service.

---

## Round 9 — Server-to-Server Federation Threats & Mitigations

| Threat | Mitigation |
| --- | --- |
| **SSRF / arbitrary outbound dialing** | Strict operator allow-list (`Federation:Peers`), `AllowAutoRedirect = false`, and `SsrfGuard` blocking loopback/private/metadata IP ranges unless `AllowPrivateAddresses = true` is explicitly configured for intranet peering. |
| **Rogue or compromised peer server** | Ed25519 request authentication (`gdot/s2s-req/v1`) pinned to operator-configured public keys, replay cache + +/- 60s timestamp window, per-peer circuit breaker & rate limits, and instant revocation (`Enabled = false`) with zero impact on local users. |
| **Compromised home server swapping remote user/server keys** | Clients independently verify remote signed device lists, KT witness quorum (`M > 0` fail-closed; `M = 0` explicit warning), and pin remote server keys in SQLCipher `federated_server_trust` with anti-downgrade checks. |
| **Client IP / metadata leakage to remote servers** | Phones never connect directly to remote servers; all lookups, prekeys, messages, media, and group ops proxy through the user's home server. Sealed Sender omits `OriginServerDomain` on stored envelopes, and capability-token media proxy hides recipient identity. |
| **Unauthorized peer scraping group ops or flooding media proxy** | `/v1/s2s/groups/{id}/ops` and `/messages` verify active `FederatedGroupRoute` membership for the calling origin domain; media proxy enforces capability token verification and a streaming `maxBytes` cap. |

## Future hardening

- [x] **SEC-09 (Phase 2): byte-only PIN keypad, raw-byte biometric storage, and native `sqlite3_key_v2` bridge.** Implemented via Option 1 + Option 2A: (1) `components/lock/secure-pin-keypad.tsx` captures numeric PINs directly into a wipeable `Uint8Array` (zeroed on submit/clear/backspace/unmount) without rendering a `TextInput` or exposing digits to third-party OS keyboards (an optional passphrase toggle remains available for alphanumeric PINs); (2) `lib/crypto/pin-kek.ts`, `lib/db/local-key-envelope.ts`, and `lib/db/kek-manager.ts` operate on wipeable `Uint8Array` buffers and zero intermediate PIN/key copies in `finally`; (3) `modules/gdot-hardware-keys` stores the biometric copy of P as raw bytes (Android Keystore + `BiometricPrompt`, iOS Keychain `biometryCurrentSet`) with one-time migration from legacy `expo-secure-store` hex entries; and (4) `patches/expo-sqlite+58.0.20.patch` exposes `applyKeyBytesAsync/Sync` and `rekeyBytesAsync/Sync` calling SQLCipher's `exsqlite3_key_v2` / `exsqlite3_rekey_v2` directly with zeroed native buffers so `lib/db/database.native.ts` never builds a `PRAGMA key` SQL string or JS hex string for K. *Completed in D-03 (native DB-key bridge):* `LocalKeyEnvelope` v4 seal/unwrap/rewrap, pure RFC 9106 Argon2id + RFC 7914 scrypt, HKDF-SHA256, AES-256-GCM, duress verification, `AuthStore` token sealing/unsealing, and per-profile SQLCipher DB key derivation now execute strictly inside native Kotlin (`modules/gdot-hardware-keys/android/`) and Swift (`modules/gdot-hardware-keys/ios/`) via `GdotNativeKeyVault`, with `patches/expo-sqlite+58.0.20.patch` exposing `applyKeyFromNativeVaultAsync/Sync` (zero-dependency reflection / `NSClassFromString` lookup of `GdotNativeKeyVaultBridge`, kept alive under R8 via `consumer-rules.pro`). `H`, `P`, and `K` never touch Hermes on native hardware-backed builds; the JS `Uint8Array` path remains only as a fallback for software-only devices, web, and unit tests. *Residual boundary:* SQLCipher holds the active key in native C memory while the DB is open, and users who opt into the alphanumeric passphrase toggle use the OS keyboard.

## S2S Mesh Relay (D-04 Option A+)

**Mitigated:** relay servers cannot read content (Signal E2EE), the sender user (Sealed Sender), the origin server, the recipient user, or the request type, because these are inside an inner envelope encrypted to the destination server (X25519 + HKDF-SHA256 + AES-256-GCM, Ed25519 origin signature). Message size is hidden by fixed padding buckets (2/8/32/128/512 KiB). Replays are rejected via `relay_seen_entries`, loops via `VisitedDomains`, and hop counts are capped (default 3, max 5). Relays that silently drop traffic are detected by missing signed `RelayReceipt`s and bypassed by the black-hole circuit breaker.

**Residual metadata:** every relay sees the **destination domain**, **hop count / visited domains**, the immediate neighbor that handed it the packet, and **timing**. A relay that is also watching the network near the origin could correlate timing. Relay is opt-in (`Federation:Relay:Enabled`, `AllowRelayTransit` both default off). See [FEDERATION.md](FEDERATION.md).

## Native DB-key vault (D-03)

The SQLCipher key is wrapped by a hardware-backed native key vault, so extracting the database file alone does not reveal messages.

## Automated CI security gate (D-08)

`npm run security:check` runs static checks plus client and server security test suites on every change. See [SECURITY_CI.md](SECURITY_CI.md).
