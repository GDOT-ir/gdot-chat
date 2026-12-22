/**
 * QR device linking (Phase 1 plan step 8; SEC-03, SEC-10, ARC-04).
 *
 * Direction (plan): the NEW device shows a QR, an EXISTING (active) device scans it.
 *
 *   QR = gdot-link:v1:{linkId}:{secret}:{ephPub}:{fingerprint}[:{name}]
 *
 *   - secret (32 B) authenticates both sides to the link session; the server only stores its hash.
 *   - ephPub is the new device's ephemeral X25519 key: the approval payload is sealed to it
 *     (X25519 → HKDF(salt = secret) → AES-256-GCM), so the server never sees it.
 *   - fingerprint = H(deviceId, identityKey, dskPublic, hwLevel, ephPub): the scanning device
 *     checks the keys the server hands it against the QR, so a server cannot swap in its own keys.
 *
 * Approval modes (all enforced again by the server's device-list validator):
 *   - pending: this device's DSK endorses the new device → PENDING for exactly the account's window (48 h unless the policy says otherwise; refused when the policy says two devices must approve). Every
 *     other own device is alerted and can veto. No USK in the payload (delivered after
 *     activation over the own-device Signal session, see usk-transfer.ts).
 *   - mik: the 24-word recovery code signs → ACTIVE now (payload carries the USK).
 *   - cosign: this device signs a draft, a second own device co-signs (DSK2) → ACTIVE now.
 */
import { gcm } from "@noble/ciphers/aes.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";
import { randomBytes } from "@noble/hashes/utils";

import type { AccountsApi, DeviceBundlePayload } from "@/lib/api/accounts-api";
import type { AuthResult } from "@/lib/api/api-types";
import type { AuthApi } from "@/lib/api/auth-api";
import type { CosignRequestDto, LinkSessionDto, LinkSessionsApi } from "@/lib/api/link-sessions-api";
import { challengeLogin } from "@/lib/auth/challenge-login";
import { base64ToBytes, base64UrlToBytes, bytesToBase64, bytesToBase64Url } from "@/lib/crypto/encoding";
import type { ICryptoKeyStore } from "@/lib/db/crypto-key-store";
import type { IIdentityStore } from "@/lib/db/identity-store";
import { USK_PRIVATE_AAD, prepareDevice, revealUskSeed, type PreparedDevice, type SignalKeyGenerator } from "./account-setup";
import { bytesEqual, compareBytes, concatBytes, utf8, uuidToBytes, zeroize } from "./bytes";
import { decodeDeviceList, decodeSignedDeviceList, encodeSignedDeviceList } from "./codec";
import {
  accountKeysOf,
  assertValidPolicy,
  buildDeviceList,
  buildRemovalDraft,
  deriveDeviceListState,
  dskRenameDevice,
  endorsedPendingEntry,
  dskStrengthenPolicy,
  mikAddDevice,
  mikRevokeDevice,
  mikRotateUsk,
  mikSetPolicy,
  removalByDevicesBlocker,
  removalByDevicesEligibility,
  endorserOf,
  sealDeviceName,
  signListWithDsk,
  type DeviceKeys,
  type DeviceListState,
} from "./device-list";
import type { IDeviceListStore } from "./device-list-store";
import { IDENTITY_WRAP_ALIAS, type HardwareKeys } from "./hardware-keys";
import { listHash, listSigMessage } from "./hash";
import { withMik } from "./mik";
import type { IOwnIdentityStore, OwnIdentity } from "./own-identity-store";
import { ed25519PublicFromSeed, verifyP256 } from "./signatures";
import { HW_LEVEL_CODES, type DeviceEntry, type DeviceList, type DevicePolicy, type HwLevel, type SignedDeviceList } from "./types";
import { classifyPolicyChange, samePolicy } from "./transition";
import { generateUsk, holdsCurrentUsk } from "./usk";
import type { ContactTrustEntry } from "./device-linking-types";
import { currentServerIdForQr, isOtherServerTag, OTHER_SERVER_QR_TEXT, qrTagFor, splitVersionedQr } from "@/lib/servers/qr-binding";

export const LINK_QR_PREFIX = "gdot-link:v1:";
/** Round 4: "gdot-link:v2:{server tag}:{v1 fields}". */
export const LINK_QR_PREFIX_V2 = "gdot-link:v2:";
const FINGERPRINT_DOMAIN = utf8("gdot/link-fp/v1");
const SEAL_INFO = utf8("gdot/link-seal/v1");
const FINGERPRINT_LEN = 16;
const MAX_QR_NAME_BYTES = 64;
/** Default name until the user renames it (round 4 decision 3: the phone model). */
export const FALLBACK_LINKED_DEVICE_NAME = "New device";

const HW_BY_CODE: Record<number, HwLevel> = Object.fromEntries(
  Object.entries(HW_LEVEL_CODES).map(([k, v]) => [v, k as HwLevel]),
) as Record<number, HwLevel>;

export class DeviceLinkError extends Error {
  constructor(
    readonly code:
      | "BAD_QR"
      | "FINGERPRINT_MISMATCH"
      | "EXPIRED"
      | "BAD_APPROVAL"
      | "WRONG_ACCOUNT"
      | "CHAIN_INVALID"
      | "NOT_IN_LIST"
      | "NOT_ACTIVE"
      | "BAD_DRAFT"
      | "POLICY_REFUSES"
      | "NO_ACCOUNT"
      | "INVALID_NAME"
      | "STALE_USK",
    message: string,
  ) {
    super(message);
    this.name = "DeviceLinkError";
  }
}

// ---------- QR ----------

export type LinkQr = {
  linkId: string;
  secret: Uint8Array;
  ephemeralPublic: Uint8Array;
  fingerprint: Uint8Array;
  /** Suggested device name (the phone model), shown to the approver; optional. */
  name: string | null;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Round 4: with a server id the code is v2 (server tag); without, v1 as before. */
export function encodeLinkQr(q: LinkQr, serverId?: string | null): string {
  const parts = [q.linkId, bytesToBase64Url(q.secret), bytesToBase64Url(q.ephemeralPublic), bytesToBase64Url(q.fingerprint)];
  if (q.name) {
    let name = utf8(q.name.trim());
    if (name.length > MAX_QR_NAME_BYTES) name = name.slice(0, MAX_QR_NAME_BYTES);
    if (name.length) parts.push(bytesToBase64Url(name));
  }
  const tag = qrTagFor(serverId);
  return tag ? LINK_QR_PREFIX_V2 + tag + ":" + parts.join(":") : LINK_QR_PREFIX + parts.join(":");
}

export function parseLinkQr(text: string, serverId?: string | null): LinkQr {
  const bad = (why: string) => new DeviceLinkError("BAD_QR", `This is not a Gdot link code (${why}).`);
  if (typeof text !== "string") throw bad("prefix");
  const v = splitVersionedQr(text, "gdot-link");
  if (!v) throw bad("prefix");
  if (isOtherServerTag(v.tag, serverId)) throw new DeviceLinkError("BAD_QR", OTHER_SERVER_QR_TEXT);
  const parts = v.body.split(":");
  if (parts.length !== 4 && parts.length !== 5) throw bad("fields");
  const [linkId, s, e, f, n] = parts as [string, string, string, string, string | undefined];
  if (!UUID_RE.test(linkId.toLowerCase())) throw bad("link id");
  let secret: Uint8Array, eph: Uint8Array, fp: Uint8Array;
  let name: string | null = null;
  try {
    secret = base64UrlToBytes(s);
    eph = base64UrlToBytes(e);
    fp = base64UrlToBytes(f);
    if (n) {
      const raw = base64UrlToBytes(n);
      if (raw.length > MAX_QR_NAME_BYTES) throw new Error("name");
      name = new TextDecoder("utf-8", { fatal: true }).decode(raw).trim() || null;
    }
  } catch {
    throw bad("encoding");
  }
  if (secret.length !== 32 || eph.length !== 32 || fp.length !== FINGERPRINT_LEN) throw bad("lengths");
  return { linkId: linkId.toLowerCase(), secret, ephemeralPublic: eph, fingerprint: fp, name };
}

/** H(domain ‖ deviceId ‖ identityKey ‖ dskPublic ‖ hwLevel ‖ ephPub), truncated to 16 bytes. */
export function linkFingerprint(k: { deviceId: string; identityKey: Uint8Array; dskPublic: Uint8Array; hwLevel: HwLevel; ephemeralPublic: Uint8Array }): Uint8Array {
  return sha256(
    concatBytes(FINGERPRINT_DOMAIN, uuidToBytes(k.deviceId), k.identityKey, k.dskPublic, new Uint8Array([HW_LEVEL_CODES[k.hwLevel]]), k.ephemeralPublic),
  ).slice(0, FINGERPRINT_LEN);
}

/** Short human code both screens show ("1234 5678"), derived from the fingerprint. */
export function linkSafetyCode(fingerprint: Uint8Array): string {
  const n = ((fingerprint[0]! << 24) | (fingerprint[1]! << 16) | (fingerprint[2]! << 8) | fingerprint[3]!) >>> 0;
  const s = String(n % 100_000_000).padStart(8, "0");
  return `${s.slice(0, 4)} ${s.slice(4)}`;
}

// ---------- sealed approval ----------

export type { ContactTrustEntry } from "./device-linking-types";

export type ApprovalPayload = {
  v: 1;
  mode: "pending" | "instant";
  accountId: string;
  userId: string;
  username: string;
  mikPublicBase64: string;
  /** Only for instant adds (the new device is ACTIVE at once). */
  uskSeedBase64?: string | null;
  /** The approver's contact-trust snapshot (who is a contact, which keys were verified). */
  contacts: ContactTrustEntry[];
};

function sealKey(shared: Uint8Array, secret: Uint8Array, linkId: string): Uint8Array {
  return hkdf(sha256, shared, secret, concatBytes(SEAL_INFO, uuidToBytes(linkId)), 32);
}

/** approverEphPub(32) ‖ nonce(12) ‖ AES-GCM(payload JSON), AAD = linkId. */
export function sealApproval(qr: Pick<LinkQr, "linkId" | "secret" | "ephemeralPublic">, payload: ApprovalPayload): Uint8Array {
  const priv = x25519.utils.randomSecretKey();
  try {
    const pub = x25519.getPublicKey(priv);
    const shared = x25519.getSharedSecret(priv, qr.ephemeralPublic);
    const key = sealKey(shared, qr.secret, qr.linkId);
    const nonce = randomBytes(12);
    const ct = gcm(key, nonce, uuidToBytes(qr.linkId)).encrypt(utf8(JSON.stringify(payload)));
    zeroize(shared, key);
    return concatBytes(pub, nonce, ct);
  } finally {
    zeroize(priv);
  }
}

export function openApproval(
  linkId: string,
  secret: Uint8Array,
  ephemeralPrivate: Uint8Array,
  sealed: Uint8Array,
): ApprovalPayload {
  if (sealed.length < 32 + 12 + 16) throw new DeviceLinkError("BAD_APPROVAL", "The approval is malformed.");
  let plain: Uint8Array;
  try {
    const shared = x25519.getSharedSecret(ephemeralPrivate, sealed.slice(0, 32));
    const key = sealKey(shared, secret, linkId);
    plain = gcm(key, sealed.slice(32, 44), uuidToBytes(linkId)).decrypt(sealed.slice(44));
    zeroize(shared, key);
  } catch {
    throw new DeviceLinkError("BAD_APPROVAL", "The approval could not be decrypted.");
  }
  let p: ApprovalPayload;
  try {
    p = JSON.parse(new TextDecoder().decode(plain)) as ApprovalPayload;
  } catch {
    throw new DeviceLinkError("BAD_APPROVAL", "The approval is not readable.");
  } finally {
    zeroize(plain);
  }
  if (p?.v !== 1 || (p.mode !== "pending" && p.mode !== "instant") || !p.accountId || !p.userId || !p.username || !p.mikPublicBase64)
    throw new DeviceLinkError("BAD_APPROVAL", "The approval is incomplete.");
  if (!Array.isArray(p.contacts)) p.contacts = [];
  return p;
}

// ---------- new device ----------

export type StartedLink = {
  linkId: string;
  expiresAt: number;
  qr: string;
  safetyCode: string;
  secret: Uint8Array;
  ephemeralPrivate: Uint8Array;
  device: PreparedDevice;
  deviceName: string;
};

/** New device: fresh keys (DSK in hardware, Signal identity, prekeys), open a link session. */
export async function startLink(opts: {
  linkApi: Pick<LinkSessionsApi, "create">;
  engine: SignalKeyGenerator;
  hardwareKeys: HardwareKeys;
  deviceName: string;
  otkCount?: number;
}): Promise<StartedLink> {
  const device = await prepareDevice({ engine: opts.engine, hardwareKeys: opts.hardwareKeys, otkCount: opts.otkCount });
  const secret = randomBytes(32);
  const ephemeralPrivate = x25519.utils.randomSecretKey();
  const ephemeralPublic = x25519.getPublicKey(ephemeralPrivate);
  const res = await opts.linkApi.create({
    secretHashBase64: bytesToBase64(sha256(secret)),
    ephemeralPublicBase64: bytesToBase64(ephemeralPublic),
    identityKeyBase64: bytesToBase64(device.keys.identityKey),
    dskPublicBase64: bytesToBase64(device.keys.dskPublic),
    hwLevel: HW_LEVEL_CODES[device.keys.hwLevel],
    device: device.bundle,
  });
  const fingerprint = linkFingerprint({ ...device.keys, ephemeralPublic });
  return {
    linkId: res.linkId,
    expiresAt: Date.parse(res.expiresAt),
    qr: encodeLinkQr({ linkId: res.linkId, secret, ephemeralPublic, fingerprint, name: opts.deviceName }, currentServerIdForQr()),
    safetyCode: linkSafetyCode(fingerprint),
    secret,
    ephemeralPrivate,
    device,
    deviceName: opts.deviceName,
  };
}

export type PollOutcome =
  | { status: "waiting" | "cosign_pending" }
  | { status: "approved"; userId: string; sealed: Uint8Array };

export async function pollLink(linkApi: Pick<LinkSessionsApi, "result">, started: Pick<StartedLink, "linkId" | "secret">): Promise<PollOutcome> {
  let r;
  try {
    r = await linkApi.result(started.linkId, bytesToBase64(started.secret));
  } catch (e) {
    const status = (e as { status?: number })?.status;
    if (status === 404 || status === 410) throw new DeviceLinkError("EXPIRED", "This link code expired. Start again.");
    throw e;
  }
  if (r.status === "approved") {
    if (!r.userId || !r.approvalCiphertextBase64) throw new DeviceLinkError("BAD_APPROVAL", "The approval is missing.");
    return { status: "approved", userId: r.userId, sealed: base64ToBytes(r.approvalCiphertextBase64) };
  }
  return { status: r.status };
}

export type CompletedLink = {
  auth: AuthResult;
  own: OwnIdentity;
  state: "PENDING" | "ACTIVE";
  activatesAt: number | null;
  /**
   * The signed waiting period in hours (P2-17): activatesAt - issuedAt of the list that added
   * this device, which the transition validator pins to the previous list's policy window.
   * Independent of this phone's clock. null when the device is ACTIVE.
   */
  pendingWindowHours: number | null;
  contacts: ContactTrustEntry[];
};

/**
 * New device, after approval: decrypt the payload, log in with the new keys, fetch and verify
 * the account's chain (pinned to the MIK from the payload), check that it lists THIS device
 * with THESE keys, then persist everything. Nothing is written before the checks pass.
 */
export async function completeLink(opts: {
  started: StartedLink;
  outcome: Extract<PollOutcome, { status: "approved" }>;
  authApi: Pick<AuthApi, "createChallenge" | "verifyChallenge">;
  /** Must be authenticated with the tokens this function sets via `setTokens` (reads the chain). */
  accountsApi: Pick<AccountsApi, "getDeviceLists">;
  setTokens: (auth: AuthResult) => Promise<void>;
  hardwareKeys: HardwareKeys;
  identityStore: IIdentityStore;
  cryptoKeyStore: ICryptoKeyStore;
  ownIdentityStore: IOwnIdentityStore;
  deviceListStore: IDeviceListStore;
  loginOrigin: string;
  now?: () => number;
}): Promise<CompletedLink> {
  const now = opts.now ?? Date.now;
  const { started, outcome } = opts;
  const payload = openApproval(started.linkId, started.secret, started.ephemeralPrivate, outcome.sealed);
  if (payload.userId !== outcome.userId) throw new DeviceLinkError("WRONG_ACCOUNT", "The approval is for a different account.");
  const device = started.device;
  const identityPrivate = device.identity.privateKey;

  const auth = await challengeLogin(opts.authApi, {
    deviceId: device.deviceId,
    identityPrivateKey: async () => identityPrivate.slice(),
    hardwareKeys: opts.hardwareKeys,
    dskAlias: device.dskAlias,
    expectedOrigin: opts.loginOrigin,
  });
  if (auth.userId !== payload.userId || auth.deviceId !== device.deviceId)
    throw new DeviceLinkError("WRONG_ACCOUNT", "The server signed this device into a different account.");
  await opts.setTokens(auth);

  const mikPublic = base64ToBytes(payload.mikPublicBase64);
  const dtos = await opts.accountsApi.getDeviceLists(payload.userId, 1);
  const chain = dtos.map((d) => decodeSignedDeviceList(base64ToBytes(d.signedDeviceListBase64)));
  const state = deriveDeviceListState(chain, { now, pinnedMik: mikPublic });
  if (!state.ok) throw new DeviceLinkError("CHAIN_INVALID", `The account's device list does not verify (${state.code}).`);
  if (state.list.accountId !== payload.accountId) throw new DeviceLinkError("WRONG_ACCOUNT", "The device list belongs to another account.");
  const me = state.devices.find((d) => d.deviceId === device.deviceId);
  if (!me || !bytesEqual(me.identityKey, device.keys.identityKey) || !bytesEqual(me.dskPublic, device.keys.dskPublic))
    throw new DeviceLinkError("NOT_IN_LIST", "This device is not in the account's device list.");

  let uskPrivateWrapped: Uint8Array = new Uint8Array(0);
  if (payload.uskSeedBase64) {
    const seed = base64ToBytes(payload.uskSeedBase64);
    try {
      if (!bytesEqual(ed25519PublicFromSeed(seed), state.list.uskPublic))
        throw new DeviceLinkError("BAD_APPROVAL", "The approval carried a key that does not belong to this account.");
      uskPrivateWrapped = await opts.hardwareKeys.wrap(IDENTITY_WRAP_ALIAS, seed, USK_PRIVATE_AAD);
    } finally {
      zeroize(seed);
    }
  }

  // GC-17: the row first — the private key is a column of it, and saving it throws without one.
  await opts.identityStore.saveLocalIdentity({
    userId: payload.userId,
    deviceId: device.deviceId,
    username: payload.username,
    registrationId: device.registrationId,
    identityKeyPublic: device.identity.publicKey,
  });
  await opts.cryptoKeyStore.saveIdentityPrivateKey(identityPrivate);
  await opts.cryptoKeyStore.saveSignedPreKey(device.signedPreKey);
  await opts.cryptoKeyStore.saveOneTimePreKeys(device.oneTimePreKeys);
  await opts.cryptoKeyStore.setNextOtkKeyId(device.oneTimePreKeys[device.oneTimePreKeys.length - 1]!.keyId + 1);
  if (device.kyberPreKeys && device.kyberPreKeys.length > 0) {
    await opts.cryptoKeyStore.saveKyberPreKeys?.(device.kyberPreKeys);
    await opts.cryptoKeyStore.setNextKyberPreKeyId?.(device.kyberPreKeys[device.kyberPreKeys.length - 1]!.keyId + 1);
  }
  const own: OwnIdentity = {
    userId: payload.userId,
    deviceId: device.deviceId,
    accountId: state.list.accountId,
    mikPublic: state.list.mikPublic,
    uskPublic: state.list.uskPublic,
    uskPrivateWrapped,
    dskAlias: device.dskAlias,
    dskPublic: device.dsk.publicKey,
    hwLevel: device.dsk.level,
    createdAt: now(),
  };
  await opts.ownIdentityStore.save(own);
  for (const s of chain) await opts.deviceListStore.save(payload.userId, s, now());
  zeroize(started.ephemeralPrivate, started.secret);
  let pendingWindowHours: number | null = null;
  if (me.effectiveState === "PENDING" && me.activatesAt !== null) {
    const addedList = chain.find((s) => s.list.version === me.addedInVersion);
    pendingWindowHours = addedList
      ? Math.round((me.activatesAt - addedList.list.issuedAt) / 3_600_000)
      : state.list.policy.pendingWindowHours;
  }
  return {
    auth,
    own,
    state: me.effectiveState,
    activatesAt: me.effectiveState === "PENDING" ? me.activatesAt : null,
    pendingWindowHours,
    contacts: payload.contacts,
  };
}

// ---------- existing device ----------

export type ScannedLink = { qr: LinkQr; session: LinkSessionDto; keys: DeviceKeys; safetyCode: string };

/** Existing device: read the session for a scanned QR and check the keys against its fingerprint. */
export async function inspectLink(linkApi: Pick<LinkSessionsApi, "get">, qrText: string): Promise<ScannedLink> {
  const qr = parseLinkQr(qrText, currentServerIdForQr());
  let session: LinkSessionDto;
  try {
    session = await linkApi.get(qr.linkId, bytesToBase64(qr.secret));
  } catch (e) {
    const status = (e as { status?: number })?.status;
    if (status === 404 || status === 410) throw new DeviceLinkError("EXPIRED", "This link code expired or was already used.");
    throw e;
  }
  const hwLevel = HW_BY_CODE[session.hwLevel];
  if (!hwLevel) throw new DeviceLinkError("FINGERPRINT_MISMATCH", "Unknown hardware level.");
  const keys: DeviceKeys = {
    deviceId: session.deviceId.toLowerCase(),
    identityKey: base64ToBytes(session.identityKeyBase64),
    dskPublic: base64ToBytes(session.dskPublicBase64),
    hwLevel,
  };
  const eph = base64ToBytes(session.ephemeralPublicBase64);
  const fp = linkFingerprint({ ...keys, ephemeralPublic: eph });
  if (!bytesEqual(fp, qr.fingerprint) || !bytesEqual(eph, qr.ephemeralPublic))
    throw new DeviceLinkError("FINGERPRINT_MISMATCH", "The server's copy of this device does not match the QR code. Do not link.");
  return { qr, session, keys, safetyCode: linkSafetyCode(fp) };
}

export type ApproverDeps = {
  linkApi: Pick<LinkSessionsApi, "approve" | "cosignDraft" | "cosign">;
  accountsApi: Pick<AccountsApi, "getDeviceLists">;
  hardwareKeys: HardwareKeys;
  own: OwnIdentity;
  username: string;
  deviceListStore?: IDeviceListStore;
  contacts?: ContactTrustEntry[];
  now?: () => number;
};

/** Fetch + verify our own chain (pinned to our MIK); this device must be ACTIVE in it. */
export async function verifiedOwnChain(
  d: Pick<ApproverDeps, "accountsApi" | "own" | "now">,
  opts: { requireActive?: boolean } = {},
): Promise<{ chain: SignedDeviceList[]; state: DeviceListState }> {
  const now = d.now ?? Date.now;
  const dtos = await d.accountsApi.getDeviceLists(d.own.userId, 1);
  const chain = dtos.map((x) => decodeSignedDeviceList(base64ToBytes(x.signedDeviceListBase64)));
  const state = deriveDeviceListState(chain, { now, pinnedMik: d.own.mikPublic });
  if (!state.ok) throw new DeviceLinkError("CHAIN_INVALID", `Your device list does not verify (${state.code}).`);
  if (opts.requireActive !== false) {
    const me = state.devices.find((x) => x.deviceId === d.own.deviceId);
    if (!me || me.effectiveState !== "ACTIVE") throw new DeviceLinkError("NOT_ACTIVE", "Only an active device can do this.");
  }
  return { chain, state };
}

async function payloadFor(d: ApproverDeps, mode: ApprovalPayload["mode"], list: DeviceList): Promise<ApprovalPayload> {
  let uskSeedBase64: string | null = null;
  // Round 8: never hand out a replaced (stale) USK — the new device asks for the current one.
  if (mode === "instant" && holdsCurrentUsk(d.own, list)) {
    const seed = await revealUskSeed(d.hardwareKeys, d.own);
    uskSeedBase64 = bytesToBase64(seed);
    zeroize(seed);
  }
  return {
    v: 1,
    mode,
    accountId: d.own.accountId,
    userId: d.own.userId,
    username: d.username,
    mikPublicBase64: bytesToBase64(d.own.mikPublic),
    uskSeedBase64,
    contacts: d.contacts ?? [],
  };
}

async function sealedName(d: ApproverDeps, list: DeviceList, deviceId: string, name: string): Promise<Uint8Array> {
  if (!holdsCurrentUsk(d.own, list)) return new Uint8Array(0);
  const seed = await revealUskSeed(d.hardwareKeys, d.own);
  try {
    return sealDeviceName(seed, deviceId, name);
  } finally {
    zeroize(seed);
  }
}

async function remember(d: ApproverDeps, s: SignedDeviceList) {
  await d.deviceListStore?.save(d.own.userId, s, (d.now ?? Date.now)());
}

/** Pending add (the account's window — 48 h by default; vetoable) endorsed and signed by THIS device's DSK. */
export async function approveLinkPending(d: ApproverDeps, scanned: ScannedLink, name?: string) {
  const { chain } = await verifiedOwnChain(d);
  const prev = chain[chain.length - 1]!;
  // Round 9: an account that asked for two devices (or the recovery code) never accepts a waiting-time add.
  if (prev.list.policy.addMode === "cosign")
    throw new DeviceLinkError("POLICY_REFUSES", "This account only adds a device when two of your devices approve it, or with your recovery code.");
  const issuedAt = Math.max((d.now ?? Date.now)(), prev.list.issuedAt + 1);
  const entry = await endorsedPendingEntry({
    hardwareKeys: d.hardwareKeys,
    endorserDeviceId: d.own.deviceId,
    endorserAlias: d.own.dskAlias,
    accountId: d.own.accountId,
    device: scanned.keys,
    addedInVersion: prev.list.version + 1,
    issuedAt,
    windowMs: prev.list.policy.pendingWindowHours * 3600 * 1000,
    encName: await sealedName(d, prev.list, scanned.keys.deviceId, name ?? scanned.qr.name ?? FALLBACK_LINKED_DEVICE_NAME),
  });
  const next = await signListWithDsk(
    d.hardwareKeys,
    d.own.deviceId,
    buildDeviceList({ prev, account: accountKeysOf(prev.list), devices: [...prev.list.devices, entry], issuedAt }),
    d.own.dskAlias,
  );
  const sealed = sealApproval(scanned.qr, await payloadFor(d, "pending", prev.list));
  const res = await d.linkApi.approve(scanned.qr.linkId, {
    secretBase64: bytesToBase64(scanned.qr.secret),
    signedDeviceListBase64: bytesToBase64(next.wire),
    approvalCiphertextBase64: bytesToBase64(sealed),
  });
  await remember(d, next.signed);
  return { result: res, activatesAt: entry.activatesAt!, list: next.signed };
}

/** Instant add with the 24-word recovery code (MIK). */
export async function approveLinkWithMik(
  d: ApproverDeps,
  scanned: ScannedLink,
  recovery: { entropy: Uint8Array; passphrase?: string },
  name?: string,
) {
  const { chain } = await verifiedOwnChain(d);
  const prev = chain[chain.length - 1]!;
  const encName = await sealedName(d, prev.list, scanned.keys.deviceId, name ?? scanned.qr.name ?? FALLBACK_LINKED_DEVICE_NAME);
  const next = await withMik(recovery.entropy, recovery.passphrase ?? "", (mik) =>
    mikAddDevice({ mik, prev, device: scanned.keys, encName, issuedAt: (d.now ?? Date.now)() }),
  );
  const sealed = sealApproval(scanned.qr, await payloadFor(d, "instant", prev.list));
  const res = await d.linkApi.approve(scanned.qr.linkId, {
    secretBase64: bytesToBase64(scanned.qr.secret),
    signedDeviceListBase64: bytesToBase64(next.wire),
    approvalCiphertextBase64: bytesToBase64(sealed),
  });
  await remember(d, next.signed);
  return { result: res, list: next.signed };
}

/** Instant add by two devices, step 1: this device endorses + signs; another own device co-signs. */
export async function startCosign(d: ApproverDeps, scanned: ScannedLink, name?: string) {
  const { chain, state } = await verifiedOwnChain(d);
  if (state.active.filter((x) => x.deviceId !== d.own.deviceId).length === 0)
    throw new DeviceLinkError("NOT_ACTIVE", "You need a second active device to approve instantly.");
  const prev = chain[chain.length - 1]!;
  const issuedAt = Math.max((d.now ?? Date.now)(), prev.list.issuedAt + 1);
  const pendingShape = await endorsedPendingEntry({
    hardwareKeys: d.hardwareKeys,
    endorserDeviceId: d.own.deviceId,
    endorserAlias: d.own.dskAlias,
    accountId: d.own.accountId,
    device: scanned.keys,
    addedInVersion: prev.list.version + 1,
    issuedAt,
    encName: await sealedName(d, prev.list, scanned.keys.deviceId, name ?? scanned.qr.name ?? FALLBACK_LINKED_DEVICE_NAME),
  });
  const entry: DeviceEntry = { ...pendingShape, state: "ACTIVE", activatesAt: null };
  const draft = buildDeviceList({ prev, account: accountKeysOf(prev.list), devices: [...prev.list.devices, entry], issuedAt });
  const sig = await d.hardwareKeys.sign(d.own.dskAlias, listSigMessage(draft.body));
  const sealed = sealApproval(scanned.qr, await payloadFor(d, "instant", prev.list));
  await d.linkApi.cosignDraft(scanned.qr.linkId, {
    secretBase64: bytesToBase64(scanned.qr.secret),
    draftBodyBase64: bytesToBase64(draft.body),
    firstSignatureBase64: bytesToBase64(sig),
    approvalCiphertextBase64: bytesToBase64(sealed),
  });
  return { draft };
}

export type CosignCheck = { request: CosignRequestDto; newDevice: DeviceEntry; firstDeviceId: string };

/**
 * Second device: check a co-sign request before showing it — the draft must extend OUR verified
 * latest list, add exactly the requested device and change nothing else, and the first
 * signature must be a valid signature by the (active) first device.
 */
export async function checkCosignRequest(d: Pick<ApproverDeps, "accountsApi" | "own" | "now">, request: CosignRequestDto): Promise<CosignCheck> {
  const { chain, state } = await verifiedOwnChain(d);
  const prev = chain[chain.length - 1]!;
  const body = base64ToBytes(request.draftBodyBase64);
  let list;
  try {
    list = decodeDeviceList(body);
  } catch {
    throw new DeviceLinkError("BAD_DRAFT", "The request is malformed.");
  }
  const fail = (why: string) => new DeviceLinkError("BAD_DRAFT", why);
  if (list.accountId !== prev.list.accountId || list.version !== prev.list.version + 1 || !bytesEqual(list.prevHash, listHash(prev.body)))
    throw fail("The request does not extend your current device list.");
  if (list.removed.length) throw fail("The request removes devices.");
  const added = list.devices.filter((x) => !prev.list.devices.some((p) => p.deviceId === x.deviceId));
  if (added.length !== 1 || list.devices.length !== prev.list.devices.length + 1) throw fail("The request must add exactly one device.");
  for (const p of prev.list.devices) {
    const same = list.devices.find((x) => x.deviceId === p.deviceId);
    if (!same || !bytesEqual(encodeEntryKey(same), encodeEntryKey(p))) throw fail("The request changes other devices.");
  }
  const nd = added[0]!;
  if (nd.deviceId !== request.newDevice.deviceId.toLowerCase() || !bytesEqual(nd.identityKey, base64ToBytes(request.newDevice.identityKeyBase64)) ||
      !bytesEqual(nd.dskPublic, base64ToBytes(request.newDevice.dskPublicBase64)))
    throw fail("The request does not match the device that asked to link.");
  const first = state.active.find((x) => x.deviceId === request.firstDeviceId.toLowerCase());
  if (!first || first.deviceId === d.own.deviceId) throw fail("The first approval is not from another active device.");
  if (!verifyP256(first.dskPublic, listSigMessage(body), base64ToBytes(request.firstSignatureBase64)))
    throw fail("The first approval's signature is invalid.");
  return { request, newDevice: nd, firstDeviceId: first.deviceId };
}

function encodeEntryKey(e: DeviceEntry): Uint8Array {
  return concatBytes(
    uuidToBytes(e.deviceId),
    e.identityKey,
    e.dskPublic,
    new Uint8Array([HW_LEVEL_CODES[e.hwLevel], e.state === "ACTIVE" ? 2 : 1]),
    utf8(String(e.activatesAt ?? "")),
    e.encName,
  );
}

/** Second device, step 2: co-sign a checked request (→ DSK2 list, new device ACTIVE). */
export async function cosignLink(d: ApproverDeps, check: CosignCheck) {
  const body = base64ToBytes(check.request.draftBodyBase64);
  const sig = await d.hardwareKeys.sign(d.own.dskAlias, listSigMessage(body));
  const res = await d.linkApi.cosign(check.request.linkId, bytesToBase64(sig));
  if (d.deviceListStore) {
    const [a, b] = [check.firstDeviceId, d.own.deviceId].sort((x, y) => compareBytes(uuidToBytes(x), uuidToBytes(y)));
    const sigs = a === d.own.deviceId ? [sig, base64ToBytes(check.request.firstSignatureBase64)] : [base64ToBytes(check.request.firstSignatureBase64), sig];
    const signer = { kind: "DSK2" as const, deviceIdA: a!, deviceIdB: b! };
    await remember(d, decodeSignedDeviceList(encodeSignedDeviceList(body, signer, sigs)));
  }
  return res;
}

/**
 * P2-08: rename any listed device (active or pending) by publishing a DSK-signed device-list
 * version with an updated `encName` sealed under the account's current USK. Refuses if this
 * phone's USK is stale or missing so a name is never sealed under an old key.
 */
export async function renameDevice(
  d: Pick<ApproverDeps, "accountsApi" | "own" | "hardwareKeys" | "deviceListStore" | "now"> & {
    submit: Pick<AccountsApi, "submitDeviceList">;
    ownIdentityStore?: IOwnIdentityStore;
  },
  targetDeviceId: string,
  newName: string,
) {
  const trimmed = newName.trim();
  if (!trimmed) throw new DeviceLinkError("INVALID_NAME", "Enter a device name.");
  const own = (await d.ownIdentityStore?.get()) ?? d.own;
  const { chain, state } = await verifiedOwnChain({ ...d, own });
  const id = targetDeviceId.toLowerCase();
  if (!state.devices.some((x) => x.deviceId === id)) {
    throw new DeviceLinkError("NOT_IN_LIST", "That device is not in your list.");
  }
  const prev = chain[chain.length - 1]!;
  if (!holdsCurrentUsk(own, prev.list)) {
    throw new DeviceLinkError("STALE_USK", "This phone does not hold your account's current key yet. Wait for it to sync before renaming devices.");
  }
  const uskSeed = await revealUskSeed(d.hardwareKeys, own);
  try {
    const encName = sealDeviceName(uskSeed, id, trimmed);
    const issuedAt = Math.max((d.now ?? Date.now)(), prev.list.issuedAt + 1);
    const next = await dskRenameDevice({
      hardwareKeys: d.hardwareKeys,
      prev,
      signerDeviceId: own.deviceId,
      targetDeviceId: id,
      encName,
      issuedAt,
      alias: own.dskAlias,
    });
    const res = await d.submit.submitDeviceList(own.userId, { signedDeviceListBase64: bytesToBase64(next.wire) });
    await d.deviceListStore?.save(own.userId, next.signed, (d.now ?? Date.now)());
    return res;
  } finally {
    zeroize(uskSeed);
  }
}

/** Veto a PENDING device with this device's DSK (any active own device may). */
export async function vetoDevice(d: Pick<ApproverDeps, "accountsApi" | "own" | "hardwareKeys" | "deviceListStore" | "now"> & { submit: Pick<AccountsApi, "submitDeviceList"> }, deviceId: string) {
  const { chain, state } = await verifiedOwnChain(d);
  const target = state.devices.find((x) => x.deviceId === deviceId);
  if (!target || target.effectiveState !== "PENDING") throw new DeviceLinkError("NOT_IN_LIST", "Only a device that is still pending can be vetoed.");
  const prev = chain[chain.length - 1]!;
  const next = await signListWithDsk(
    d.hardwareKeys,
    d.own.deviceId,
    buildDeviceList({
      prev,
      account: accountKeysOf(prev.list),
      devices: prev.list.devices.filter((x) => x.deviceId !== deviceId),
      removed: [{ deviceId, reason: "VETO" }],
      issuedAt: (d.now ?? Date.now)(),
    }),
    d.own.dskAlias,
  );
  const res = await d.submit.submitDeviceList(d.own.userId, { signedDeviceListBase64: bytesToBase64(next.wire) });
  await d.deviceListStore?.save(d.own.userId, next.signed, (d.now ?? Date.now)());
  return res;
}

export type UskRotatedEvent = { oldUskPublic: Uint8Array | null; newUskPublic: Uint8Array; listVersion: number };

export type PendingUskReconcileResult =
  | { outcome: "none" }
  | { outcome: "deferred" }
  | { outcome: "promoted"; own: OwnIdentity; event: UskRotatedEvent }
  | { outcome: "already-current" }
  | { outcome: "discarded" };

/**
 * Counts active MIK USK-rotation submissions so a concurrent `DeviceLinkService.refresh()`
 * cannot discard a freshly staged `pendingUsk` before the in-flight HTTP request finishes.
 */
let inFlightUskSubmits = 0;

/**
 * True when `err` is an explicit HTTP 4xx server rejection (excluding 408 Request Timeout),
 * meaning the server definitely did not commit the submitted device list.
 */
function isDefiniteClientRejection(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const status = (err as { status?: unknown }).status;
  return typeof status === "number" && status >= 400 && status < 500 && status !== 408;
}

/**
 * P2-09: shared write-ahead staging + submit + commit flow for MIK-signed USK rotations.
 * Stages the hardware-wrapped new USK in `pending_usk` BEFORE submitting so a crash or dropped
 * response after server accept is recovered automatically on the next verified sync.
 */
async function stageSubmitAndCommitUskRotation(d: {
  own: OwnIdentity;
  hadCurrent: boolean;
  newUskPublic: Uint8Array;
  wrapped: Uint8Array;
  next: { wire: Uint8Array; signed: SignedDeviceList };
  submit: Pick<AccountsApi, "submitDeviceList">;
  ownIdentityStore: IOwnIdentityStore;
  deviceListStore?: IDeviceListStore;
  now?: () => number;
  onUskRotated?: (e: UskRotatedEvent) => Promise<unknown>;
}) {
  let res;
  inFlightUskSubmits += 1;
  try {
    await d.ownIdentityStore.savePendingUsk({
      uskPublic: d.newUskPublic,
      uskPrivateWrapped: d.wrapped,
      listVersion: d.next.signed.list.version,
    });
    try {
      res = await d.submit.submitDeviceList(d.own.userId, { signedDeviceListBase64: bytesToBase64(d.next.wire) });
    } catch (err) {
      if (isDefiniteClientRejection(err)) {
        await d.ownIdentityStore.clearPendingUsk().catch(() => undefined);
      }
      throw err;
    }
    await d.ownIdentityStore.save({ ...d.own, uskPublic: d.newUskPublic, uskPrivateWrapped: d.wrapped });
    await d.ownIdentityStore.clearPendingUsk();
  } finally {
    inFlightUskSubmits -= 1;
  }
  await d.deviceListStore?.save(d.own.userId, d.next.signed, (d.now ?? Date.now)());
  try {
    await d.onUskRotated?.({
      oldUskPublic: d.hadCurrent ? d.own.uskPublic : null,
      newUskPublic: d.newUskPublic,
      listVersion: d.next.signed.list.version,
    });
  } catch {
    // best effort: other devices also ask for the new USK themselves
  }
  return res;
}

/**
 * P2-09: reconcile a write-ahead staged pending USK against a freshly verified own device list.
 * - Matches `latestList.uskPublic`: promotes into `own_identity`, clears the pending slot, and
 *   runs best-effort `onUskRotated` so contact cross-signatures re-sign and other devices sync.
 * - Does not match: discards the obsolete pending slot without touching the active USK.
 */
export async function reconcilePendingUsk(d: {
  ownIdentityStore: IOwnIdentityStore;
  own: OwnIdentity;
  latestList: DeviceList;
  onUskRotated?: (e: UskRotatedEvent) => Promise<unknown>;
}): Promise<PendingUskReconcileResult> {
  if (inFlightUskSubmits > 0) return { outcome: "deferred" };
  const pending = await d.ownIdentityStore.getPendingUsk();
  if (!pending) return { outcome: "none" };
  const own = (await d.ownIdentityStore.get()) ?? d.own;
  if (bytesEqual(d.latestList.uskPublic, pending.uskPublic)) {
    if (holdsCurrentUsk(own, d.latestList)) {
      await d.ownIdentityStore.clearPendingUsk();
      return { outcome: "already-current" };
    }
    const updated: OwnIdentity = {
      ...own,
      uskPublic: pending.uskPublic,
      uskPrivateWrapped: pending.uskPrivateWrapped,
    };
    await d.ownIdentityStore.save(updated);
    await d.ownIdentityStore.clearPendingUsk();
    const event: UskRotatedEvent = {
      oldUskPublic: own.uskPrivateWrapped.length > 0 ? own.uskPublic : null,
      newUskPublic: pending.uskPublic,
      listVersion: d.latestList.version,
    };
    try {
      await d.onUskRotated?.(event);
    } catch {
      // best effort: other devices also ask for the new USK themselves
    }
    return { outcome: "promoted", own: updated, event };
  }
  await d.ownIdentityStore.clearPendingUsk();
  return { outcome: "discarded" };
}

/**
 * Remove any other own device (ACTIVE or PENDING) with the 24-word recovery code (MIK).
 *
 * Phase 2 round 8: the removal also replaces the USK in the same list version — a new key pair,
 * certified by the MIK, with every remaining device name re-sealed under it — so the removed
 * device's copy of the USK no longer signs anything we trust and cannot read the new names.
 * Order (P2-09): wrap the new seed, stage it in `pending_usk` without touching the active USK,
 * submit, then promote into `own_identity` and clear `pending_usk`. `onUskRotated` then
 * re-signs contact cross-signatures and pushes the new USK to our other devices; it never blocks
 * or undoes the removal (offline devices catch up when they come online).
 */
export async function revokeDeviceWithMik(
  d: Pick<ApproverDeps, "accountsApi" | "own" | "deviceListStore" | "now" | "hardwareKeys"> & {
    submit: Pick<AccountsApi, "submitDeviceList">;
    ownIdentityStore: IOwnIdentityStore;
    onUskRotated?: (e: UskRotatedEvent) => Promise<unknown>;
  },
  deviceId: string,
  recovery: { entropy: Uint8Array; passphrase?: string },
) {
  const own = (await d.ownIdentityStore.get()) ?? d.own;
  const { chain, state } = await verifiedOwnChain({ ...d, own }, { requireActive: false });
  const id = deviceId.toLowerCase();
  if (id === own.deviceId) throw new DeviceLinkError("NOT_IN_LIST", "Use Log out to remove this phone.");
  if (!state.devices.some((x) => x.deviceId === id)) throw new DeviceLinkError("NOT_IN_LIST", "That device is not in your list.");
  const prev = chain[chain.length - 1]!;
  const issuedAt = Math.max((d.now ?? Date.now)(), prev.list.issuedAt + 1);
  const hadCurrent = holdsCurrentUsk(own, prev.list);
  const oldSeed = hadCurrent ? await revealUskSeed(d.hardwareKeys, own) : null;
  const newUsk = generateUsk();
  try {
    const next = await withMik(recovery.entropy, recovery.passphrase ?? "", (mik) =>
      mikRevokeDevice({ mik, prev, deviceId: id, issuedAt, rotateUsk: { newUsk, oldSeed } }),
    );
    const wrapped = await d.hardwareKeys.wrap(IDENTITY_WRAP_ALIAS, newUsk.seed, USK_PRIVATE_AAD);
    return await stageSubmitAndCommitUskRotation({
      own,
      hadCurrent,
      newUskPublic: newUsk.publicKey,
      wrapped,
      next,
      submit: d.submit,
      ownIdentityStore: d.ownIdentityStore,
      deviceListStore: d.deviceListStore,
      now: d.now,
      onUskRotated: d.onUskRotated,
    });
  } finally {
    if (oldSeed) zeroize(oldSeed);
    zeroize(newUsk.seed);
  }
}

/**
 * Standalone USK rotation with the 24-word recovery code (P2-06): keeps every device and the
 * approval policy unchanged, certifies a new USK with the MIK, and re-seals every device name
 * under it (or clears unreadable names when this device does not hold the current USK).
 * Order mirrors `revokeDeviceWithMik` (P2-09): wrap, stage in `pending_usk`, submit, promote
 * into `own_identity` and clear `pending_usk`, then best-effort `onUskRotated`.
 */
export async function rotateUskWithRecoveryCode(
  d: Pick<ApproverDeps, "accountsApi" | "own" | "deviceListStore" | "now" | "hardwareKeys"> & {
    submit: Pick<AccountsApi, "submitDeviceList">;
    ownIdentityStore: IOwnIdentityStore;
    onUskRotated?: (e: UskRotatedEvent) => Promise<unknown>;
  },
  recovery: { entropy: Uint8Array; passphrase?: string },
) {
  const own = (await d.ownIdentityStore.get()) ?? d.own;
  const { chain } = await verifiedOwnChain({ ...d, own }, { requireActive: false });
  const prev = chain[chain.length - 1]!;
  const issuedAt = Math.max((d.now ?? Date.now)(), prev.list.issuedAt + 1);
  const hadCurrent = holdsCurrentUsk(own, prev.list);
  const oldSeed = hadCurrent ? await revealUskSeed(d.hardwareKeys, own) : null;
  const newUsk = generateUsk();
  try {
    const next = await withMik(recovery.entropy, recovery.passphrase ?? "", (mik) =>
      mikRotateUsk({ mik, prev, issuedAt, rotateUsk: { newUsk, oldSeed } }),
    );
    const wrapped = await d.hardwareKeys.wrap(IDENTITY_WRAP_ALIAS, newUsk.seed, USK_PRIVATE_AAD);
    return await stageSubmitAndCommitUskRotation({
      own,
      hadCurrent,
      newUskPublic: newUsk.publicKey,
      wrapped,
      next,
      submit: d.submit,
      ownIdentityStore: d.ownIdentityStore,
      deviceListStore: d.deviceListStore,
      now: d.now,
      onUskRotated: d.onUskRotated,
    });
  } finally {
    if (oldSeed) zeroize(oldSeed);
    zeroize(newUsk.seed);
  }
}

export type { DeviceBundlePayload };

// ---------- round 9: approval policy ----------

type PolicyDeps = Pick<ApproverDeps, "accountsApi" | "own" | "deviceListStore" | "now" | "hardwareKeys"> & { submit: Pick<AccountsApi, "submitDeviceList"> };

/** Make the account stricter (longer wait, two devices to add, no removal by devices) with this one device. */
export async function strengthenPolicyWithDsk(d: PolicyDeps, policy: DevicePolicy) {
  const { chain } = await verifiedOwnChain(d);
  const prev = chain[chain.length - 1]!;
  const next = await dskStrengthenPolicy({ hardwareKeys: d.hardwareKeys, prev, deviceId: d.own.deviceId, policy, issuedAt: (d.now ?? Date.now)(), alias: d.own.dskAlias });
  const res = await d.submit.submitDeviceList(d.own.userId, { signedDeviceListBase64: bytesToBase64(next.wire) });
  await d.deviceListStore?.save(d.own.userId, next.signed, (d.now ?? Date.now)());
  return res;
}

/** Any policy change — the only way to make the account less strict — signed with the recovery code. */
export async function changePolicyWithMik(d: PolicyDeps, policy: DevicePolicy, recovery: { entropy: Uint8Array; passphrase?: string }) {
  const { chain } = await verifiedOwnChain(d, { requireActive: false });
  const prev = chain[chain.length - 1]!;
  const next = await withMik(recovery.entropy, recovery.passphrase ?? "", (mik) => mikSetPolicy({ mik, prev, policy, issuedAt: (d.now ?? Date.now)() }));
  const res = await d.submit.submitDeviceList(d.own.userId, { signedDeviceListBase64: bytesToBase64(next.wire) });
  await d.deviceListStore?.save(d.own.userId, next.signed, (d.now ?? Date.now)());
  return res;
}

/** True when `to` can be applied by one device (it only makes the account stricter). */
export function policyNeedsRecoveryCode(from: DevicePolicy, to: DevicePolicy): boolean {
  assertValidPolicy(to);
  return classifyPolicyChange(from, to).weakens;
}

export { samePolicy };

// ---------- round 9: removing a device with two other devices ----------

/** What the first device sends the others over the own-device Signal channel (never the server). */
export type RemovalCosignRequest = {
  requestId: string;
  targetDeviceId: string;
  firstDeviceId: string;
  draftBodyBase64: string;
  firstSignatureBase64: string;
};

/** Registered and seen by a device before it shows a removal request. */
export type RemovalCosignCheck = { request: RemovalCosignRequest; targetDeviceId: string; firstDeviceId: string; draft: DeviceList; prev: SignedDeviceList };

type RemovalDeps = Pick<ApproverDeps, "accountsApi" | "own" | "hardwareKeys" | "now">;

/**
 * Step 1 (first device): the account's policy must allow removal by devices; the target must be
 * another ACTIVE device that endorsed nobody still listed; at least one more active device must be
 * able to co-sign. Returns the request for the co-signing candidates (every other active device).
 */
export async function startRemovalCosign(d: RemovalDeps, deviceId: string): Promise<{ request: RemovalCosignRequest; candidates: string[] }> {
  const { chain, state } = await verifiedOwnChain(d);
  const prev = chain[chain.length - 1]!;
  const id = deviceId.toLowerCase();
  if (prev.list.policy.removeByDevices !== "cosign") throw new DeviceLinkError("POLICY_REFUSES", "Removing a device with two other devices is turned off for this account.");
  if (id === d.own.deviceId) throw new DeviceLinkError("NOT_IN_LIST", "Use Log out to remove this phone.");
  const check = removalByDevicesEligibility({
    policy: prev.list.policy,
    devices: state.devices.map((x) => ({ deviceId: x.deviceId, state: x.effectiveState, endorserDeviceId: endorserOf(x) })),
    ownDeviceId: d.own.deviceId,
    targetDeviceId: id,
  });
  if (!check.ok) {
    switch (check.reason) {
      case "NOT_ACTIVE":
        throw new DeviceLinkError("NOT_ACTIVE", "A device that is still waiting can be cancelled by any one of your devices.");
      case "ENDORSED_OTHERS":
        throw new DeviceLinkError("POLICY_REFUSES", "This device approved another device that is still in your list. Remove that one first, or use your recovery code.");
      case "NEED_THIRD_DEVICE":
        throw new DeviceLinkError("NOT_ACTIVE", "You need a third active device to remove this one without the recovery code.");
      default:
        throw new DeviceLinkError("NOT_IN_LIST", "That device is not in your list.");
    }
  }
  const candidates = check.cosigners;
  const issuedAt = Math.max((d.now ?? Date.now)(), prev.list.issuedAt + 1);
  const draft = buildRemovalDraft(prev, id, issuedAt);
  const sig = await d.hardwareKeys.sign(d.own.dskAlias, listSigMessage(draft.body));
  return {
    request: {
      requestId: bytesToBase64Url(randomBytes(12)),
      targetDeviceId: id,
      firstDeviceId: d.own.deviceId,
      draftBodyBase64: bytesToBase64(draft.body),
      firstSignatureBase64: bytesToBase64(sig),
    },
    candidates,
  };
}

/**
 * Step 2 (second device): trust nothing in the request. It must extend OUR verified latest list,
 * remove exactly the named active device (REVOKE) and change nothing else (same policy, same USK,
 * every other entry byte for byte), the first signer must be another active device, and its
 * signature must verify.
 */
export async function checkRemovalCosign(d: RemovalDeps, request: RemovalCosignRequest): Promise<RemovalCosignCheck> {
  const { chain, state } = await verifiedOwnChain(d);
  const prev = chain[chain.length - 1]!;
  const fail = (why: string) => new DeviceLinkError("BAD_DRAFT", why);
  if (prev.list.policy.removeByDevices !== "cosign") throw new DeviceLinkError("POLICY_REFUSES", "Removing a device with two other devices is turned off for this account.");
  const body = base64ToBytes(request.draftBodyBase64);
  let list: DeviceList;
  try {
    list = decodeDeviceList(body);
  } catch {
    throw fail("The request is malformed.");
  }
  if (list.accountId !== prev.list.accountId || list.version !== prev.list.version + 1 || !bytesEqual(list.prevHash, listHash(prev.body)))
    throw fail("The request does not extend your current device list.");
  const target = request.targetDeviceId.toLowerCase();
  const first = request.firstDeviceId.toLowerCase();
  const tEntry = state.devices.find((x) => x.deviceId === target);
  if (!tEntry || tEntry.effectiveState !== "ACTIVE") throw fail("The device to remove is not an active device of yours.");
  if (target === d.own.deviceId || target === first) throw fail("A device cannot take part in its own removal.");
  if (list.removed.length !== 1 || list.removed[0]!.deviceId !== target || list.removed[0]!.reason !== "REVOKE") throw fail("The request removes something else.");
  if (!samePolicy(list.policy, prev.list.policy) || !bytesEqual(list.uskPublic, prev.list.uskPublic) || !bytesEqual(list.uskCertSig, prev.list.uskCertSig))
    throw fail("The request changes more than one device.");
  const keep = prev.list.devices.filter((x) => x.deviceId !== target);
  if (list.devices.length !== keep.length) throw fail("The request changes other devices.");
  for (const p of keep) {
    const same = list.devices.find((x) => x.deviceId === p.deviceId);
    const certSame = same && same.dskCert.kind === p.dskCert.kind && bytesEqual(same.dskCert.sig, p.dskCert.sig) &&
      (p.dskCert.kind === "MIK" || (same.dskCert.kind === "ENDORSED" && same.dskCert.endorserDeviceId === p.dskCert.endorserDeviceId));
    if (!same || !certSame || !bytesEqual(encodeEntryKey(same), encodeEntryKey(p)) || same.addedInVersion !== p.addedInVersion)
      throw fail("The request changes other devices.");
  }
  if (removalByDevicesBlocker(prev.list, target) !== null) throw fail("That device approved another device that is still listed.");
  const firstEntry = state.active.find((x) => x.deviceId === first);
  if (!firstEntry || first === d.own.deviceId) throw fail("The first approval is not from another active device.");
  if (!verifyP256(firstEntry.dskPublic, listSigMessage(body), base64ToBytes(request.firstSignatureBase64)))
    throw fail("The first approval's signature is invalid.");
  return { request, targetDeviceId: target, firstDeviceId: first, draft: list, prev };
}

/** Step 3 (second device): co-sign a checked request and submit the two-device list. */
export async function cosignRemoval(
  d: RemovalDeps & { submit: Pick<AccountsApi, "submitDeviceList">; deviceListStore?: IDeviceListStore },
  check: RemovalCosignCheck,
) {
  const body = base64ToBytes(check.request.draftBodyBase64);
  const mySig = await d.hardwareKeys.sign(d.own.dskAlias, listSigMessage(body));
  const firstSig = base64ToBytes(check.request.firstSignatureBase64);
  const [a, b] = [check.firstDeviceId, d.own.deviceId].sort((x, y) => compareBytes(uuidToBytes(x), uuidToBytes(y)));
  const sigs = a === d.own.deviceId ? [mySig, firstSig] : [firstSig, mySig];
  const wire = encodeSignedDeviceList(body, { kind: "DSK2", deviceIdA: a!, deviceIdB: b! }, sigs);
  const res = await d.submit.submitDeviceList(d.own.userId, { signedDeviceListBase64: bytesToBase64(wire) });
  await d.deviceListStore?.save(d.own.userId, decodeSignedDeviceList(wire), (d.now ?? Date.now)());
  return res;
}
