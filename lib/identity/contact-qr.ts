/**
 * FEAT-47: Signed Contact QR / fragment-only invite link.
 *
 * Link format (STRICTLY fragment-only, NEVER a server URL query string):
 *   gdotchat://contact#<base64url(utf8(JSON.stringify(ContactInvitePayloadV1)))>
 *
 * Why fragment (#...)?
 *   Per RFC 3986, URL fragments are never sent in HTTP requests and never appear in server or
 *   reverse-proxy access logs. Putting the rotatable delivery access key (dk) in the fragment
 *   keeps it strictly client-side. Links carrying a '?' query string are rejected.
 *
 * Signing & verification:
 *   The payload is signed with the sender's account USK (Ed25519), which is certified by the
 *   sender's MIK inside their signed, KT-logged device list. Scanners verify:
 *     1. Not expired (expiresAt > now) and not implausibly far in the future.
 *     2. MIK fingerprint matches the KT-verified device list for userId.
 *     3. Every advertised deviceId is ACTIVE in the KT-verified device list.
 *     4. Ed25519 signature validates under the KT-verified uskPublic.
 *
 * Revocation:
 *   Rotating the delivery access key (SealedSenderService.rotateDeliveryAccessKey) immediately
 *   updates the server's DeliveryAccessKeyHash, invalidating every previously shared QR/link.
 */
import { fastSha256 } from "@/lib/crypto/fast-crypto";

import {
  base64ToBytes,
  base64UrlToBytes,
  bytesToBase64Url,
  bytesToText,
  textToBytes,
} from "@/lib/crypto/encoding";
import { DELIVERY_ACCESS_KEY_BYTES } from "@/lib/crypto/sealed-sender";
import { normalizeServerDomain } from "@/lib/federation/handle-parser";

import { bytesEqual, bytesToHex, hexToBytes, utf8 } from "./bytes";
import type { IDeviceListStore } from "./device-list-store";
import { signEd25519, verifyEd25519 } from "./signatures";

export const CONTACT_INVITE_SCHEME = "gdotchat://contact#";
export const CONTACT_INVITE_VERSION = 1;
export const DEFAULT_CONTACT_INVITE_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_CONTACT_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_CONTACT_INVITE_CLOCK_SKEW_MS = 5 * 60 * 1000;
export const MAX_CONTACT_INVITE_DEVICES = 8;
export const MAX_CONTACT_INVITE_LINK_LENGTH = 2048;

const DOMAIN_SEP = "gdot/contact-invite/v1";

export type ContactInviteDevice = {
  deviceId: string;
  /** 16-byte rotatable sealed-sender delivery access key, standard base64. */
  dk: string;
};

export type ContactInvitePayloadV1 = {
  v: 1;
  userId: string;
  serverDomain: string;
  devices: ContactInviteDevice[];
  /** Lowercase hex SHA-256 of the account's MIK public key (64 hex chars). */
  mikFingerprint: string;
  issuedAt: number;
  expiresAt: number;
  /** Base64url Ed25519 signature by the account USK over canonical invite bytes. */
  sig: string;
};

export type ContactInviteRejectReason =
  | "invalid_format"
  | "query_forbidden"
  | "too_long"
  | "unsupported_version"
  | "invalid_devices"
  | "expired"
  | "not_yet_valid"
  | "ttl_too_long"
  | "self_invite"
  | "unverified_identity"
  | "mik_mismatch"
  | "device_not_active"
  | "invalid_signature";

export type ParseContactInviteResult =
  | { ok: true; payload: ContactInvitePayloadV1 }
  | { ok: false; reason: ContactInviteRejectReason };

export type VerifyContactInviteResult =
  | {
      ok: true;
      payload: ContactInvitePayloadV1;
      verifiedVersion: number;
    }
  | { ok: false; reason: ContactInviteRejectReason };

export type ContactInviteVerifyDeps = {
  localUserId?: string | null;
  peerDirectory: {
    verifiedDevices(
      userId: string,
      opts?: { force?: boolean },
    ): Promise<{
      userId: string;
      devices: { deviceId: string }[];
      blocked: string | null;
      version: number;
    }>;
  };
  deviceListStore: Pick<IDeviceListStore, "latest">;
  now?: () => number;
};

export type AcceptContactInviteDeps = ContactInviteVerifyDeps & {
  rememberPeerDeliveryKey: (
    deviceId: string,
    keyBase64: string,
    updatedAt?: number,
  ) => Promise<boolean>;
  ensureConversation?: (args: {
    userId: string;
    serverDomain: string;
    primaryDeviceId: string;
  }) => Promise<unknown>;
};

export type AcceptContactInviteResult =
  | {
      ok: true;
      userId: string;
      serverDomain: string;
      storedDevices: number;
      payload: ContactInvitePayloadV1;
    }
  | { ok: false; reason: ContactInviteRejectReason };

/** Compute lowercase hex SHA-256 fingerprint of a 32-byte MIK public key. */
export function computeMikFingerprint(mikPublic: Uint8Array): string {
  return bytesToHex(fastSha256(mikPublic));
}

function isNonEmptyId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 128;
}

function isValidDkBase64(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 64) return false;
  try {
    return base64ToBytes(value).length === DELIVERY_ACCESS_KEY_BYTES;
  } catch {
    return false;
  }
}

function isValidHexSha256(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function sortDevicesCanonical(devices: readonly ContactInviteDevice[]): ContactInviteDevice[] {
  return [...devices]
    .map((d) => ({ deviceId: d.deviceId.trim(), dk: d.dk }))
    .sort((a, b) => (a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0));
}

/** Canonical domain-separated bytes signed by USK and verified by scanners. */
export function contactInviteSignMessage(
  payload: Omit<ContactInvitePayloadV1, "sig">,
): Uint8Array {
  const ordered = sortDevicesCanonical(payload.devices);
  const devicesPart = ordered.map((d) => d.deviceId + ":" + d.dk).join(",");
  const canonical = [
    DOMAIN_SEP,
    String(payload.v),
    payload.userId,
    payload.serverDomain,
    payload.mikFingerprint,
    String(payload.issuedAt),
    String(payload.expiresAt),
    devicesPart,
  ].join("\0");
  return utf8(canonical);
}

/** Sign and build a versioned ContactInvitePayloadV1. */
export function createSignedContactInvite(args: {
  userId: string;
  serverDomain?: string | null;
  devices: readonly ContactInviteDevice[];
  mikPublic: Uint8Array;
  uskSeed: Uint8Array;
  issuedAt?: number;
  ttlMs?: number;
}): ContactInvitePayloadV1 {
  if (!isNonEmptyId(args.userId)) throw new Error("Invalid userId");
  const ordered = sortDevicesCanonical(args.devices);
  if (ordered.length === 0 || ordered.length > MAX_CONTACT_INVITE_DEVICES) {
    throw new Error("Contact invite must include 1 to " + MAX_CONTACT_INVITE_DEVICES + " devices");
  }
  const seen = new Set<string>();
  for (const d of ordered) {
    if (!isNonEmptyId(d.deviceId) || !isValidDkBase64(d.dk)) {
      throw new Error("Invalid device entry in contact invite");
    }
    if (seen.has(d.deviceId)) throw new Error("Duplicate deviceId in contact invite");
    seen.add(d.deviceId);
  }
  const issuedAt = Math.floor(args.issuedAt ?? Date.now());
  const ttlMs = Math.floor(args.ttlMs ?? DEFAULT_CONTACT_INVITE_TTL_MS);
  if (!Number.isSafeInteger(issuedAt) || issuedAt <= 0) throw new Error("Invalid issuedAt");
  if (ttlMs <= 0 || ttlMs > MAX_CONTACT_INVITE_TTL_MS) {
    throw new Error("Contact invite TTL must be between 1ms and 7 days");
  }
  const expiresAt = issuedAt + ttlMs;
  const serverDomain = normalizeServerDomain(args.serverDomain ?? null) ?? "";
  const mikFingerprint = computeMikFingerprint(args.mikPublic);

  const body: Omit<ContactInvitePayloadV1, "sig"> = {
    v: CONTACT_INVITE_VERSION,
    userId: args.userId.trim(),
    serverDomain,
    devices: ordered,
    mikFingerprint,
    issuedAt,
    expiresAt,
  };
  const sigBytes = signEd25519(args.uskSeed, contactInviteSignMessage(body));
  return { ...body, sig: bytesToBase64Url(sigBytes) };
}

/** Encode a signed payload into a fragment-only gdotchat://contact#<base64url> link. */
export function encodeContactInviteLink(payload: ContactInvitePayloadV1): string {
  const encoded = bytesToBase64Url(textToBytes(JSON.stringify(payload)));
  const link = CONTACT_INVITE_SCHEME + encoded;
  if (link.length > MAX_CONTACT_INVITE_LINK_LENGTH) {
    throw new Error("Contact invite link exceeds maximum length");
  }
  return link;
}

/** True if rawUrl targets the gdotchat://contact invite route (with fragment or forbidden query). */
export function isContactInviteUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== "string") return false;
  return /^gdotchat:\/\/contact(?:[?#]|$)/i.test(rawUrl.trim());
}

/** Parse and structurally validate a gdotchat://contact#<base64url> link (never accepts '?' query). */
export function parseContactInviteLink(rawInput: string): ParseContactInviteResult {
  if (typeof rawInput !== "string") return { ok: false, reason: "invalid_format" };
  const trimmed = rawInput.trim();
  if (trimmed.length === 0) return { ok: false, reason: "invalid_format" };
  if (trimmed.length > MAX_CONTACT_INVITE_LINK_LENGTH) {
    return { ok: false, reason: "too_long" };
  }
  if (!/^gdotchat:\/\/contact(?=[?#])/i.test(trimmed)) {
    return { ok: false, reason: "invalid_format" };
  }
  const qIdx = trimmed.indexOf("?");
  const hashIdx = trimmed.indexOf("#");
  if (qIdx >= 0 && (hashIdx < 0 || qIdx < hashIdx)) {
    return { ok: false, reason: "query_forbidden" };
  }
  if (hashIdx < 0) return { ok: false, reason: "invalid_format" };
  const fragment = trimmed.slice(hashIdx + 1);
  if (!fragment || !/^[A-Za-z0-9-_]+$/.test(fragment)) {
    return { ok: false, reason: "invalid_format" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(bytesToText(base64UrlToBytes(fragment)));
  } catch {
    return { ok: false, reason: "invalid_format" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "invalid_format" };
  }
  const obj = parsed as Partial<ContactInvitePayloadV1>;
  if (obj.v !== CONTACT_INVITE_VERSION) return { ok: false, reason: "unsupported_version" };
  if (!isNonEmptyId(obj.userId)) return { ok: false, reason: "invalid_format" };
  if (typeof obj.serverDomain !== "string" || obj.serverDomain.length > 253) {
    return { ok: false, reason: "invalid_format" };
  }
  const normDomain = obj.serverDomain.length === 0 ? "" : normalizeServerDomain(obj.serverDomain);
  if (normDomain === null) return { ok: false, reason: "invalid_format" };
  if (!isValidHexSha256(obj.mikFingerprint)) return { ok: false, reason: "invalid_format" };
  if (
    typeof obj.issuedAt !== "number" ||
    !Number.isSafeInteger(obj.issuedAt) ||
    obj.issuedAt <= 0 ||
    typeof obj.expiresAt !== "number" ||
    !Number.isSafeInteger(obj.expiresAt) ||
    obj.expiresAt <= obj.issuedAt
  ) {
    return { ok: false, reason: "invalid_format" };
  }
  if (obj.expiresAt - obj.issuedAt > MAX_CONTACT_INVITE_TTL_MS) {
    return { ok: false, reason: "ttl_too_long" };
  }
  if (!Array.isArray(obj.devices) || obj.devices.length === 0 || obj.devices.length > MAX_CONTACT_INVITE_DEVICES) {
    return { ok: false, reason: "invalid_devices" };
  }
  const seen = new Set<string>();
  const devices: ContactInviteDevice[] = [];
  for (const rawDev of obj.devices) {
    if (!rawDev || typeof rawDev !== "object") return { ok: false, reason: "invalid_devices" };
    const d = rawDev as Partial<ContactInviteDevice>;
    if (!isNonEmptyId(d.deviceId) || !isValidDkBase64(d.dk)) {
      return { ok: false, reason: "invalid_devices" };
    }
    const id = d.deviceId.trim();
    if (seen.has(id)) return { ok: false, reason: "invalid_devices" };
    seen.add(id);
    devices.push({ deviceId: id, dk: d.dk });
  }
  if (typeof obj.sig !== "string" || !/^[A-Za-z0-9-_]{86,88}$/.test(obj.sig)) {
    return { ok: false, reason: "invalid_signature" };
  }

  return {
    ok: true,
    payload: {
      v: CONTACT_INVITE_VERSION,
      userId: obj.userId.trim(),
      serverDomain: normDomain,
      devices,
      mikFingerprint: obj.mikFingerprint,
      issuedAt: obj.issuedAt,
      expiresAt: obj.expiresAt,
      sig: obj.sig,
    },
  };
}

/** Verify expiry, KT-verified MIK fingerprint, active device membership, and Ed25519 USK signature. */
export async function verifyContactInvite(
  payload: ContactInvitePayloadV1,
  deps: ContactInviteVerifyDeps,
): Promise<VerifyContactInviteResult> {
  const now = (deps.now ?? Date.now)();
  if (payload.expiresAt <= now) return { ok: false, reason: "expired" };
  if (payload.issuedAt > now + MAX_CONTACT_INVITE_CLOCK_SKEW_MS) {
    return { ok: false, reason: "not_yet_valid" };
  }
  if (payload.expiresAt - payload.issuedAt > MAX_CONTACT_INVITE_TTL_MS) {
    return { ok: false, reason: "ttl_too_long" };
  }

  const verified = await deps.peerDirectory.verifiedDevices(payload.userId, { force: true });
  if (verified.blocked === "mik_changed") return { ok: false, reason: "mik_mismatch" };
  if (verified.blocked !== null || verified.version <= 0) {
    return { ok: false, reason: "unverified_identity" };
  }
  const latest = await deps.deviceListStore.latest(payload.userId);
  if (!latest) return { ok: false, reason: "unverified_identity" };

  const expectedMikFp = fastSha256(latest.signed.list.mikPublic);
  let claimedMikFp: Uint8Array;
  try {
    claimedMikFp = hexToBytes(payload.mikFingerprint);
  } catch {
    return { ok: false, reason: "invalid_format" };
  }
  if (!bytesEqual(expectedMikFp, claimedMikFp)) {
    return { ok: false, reason: "mik_mismatch" };
  }

  const activeIds = new Set(verified.devices.map((d) => d.deviceId));
  for (const d of payload.devices) {
    if (!activeIds.has(d.deviceId)) return { ok: false, reason: "device_not_active" };
  }

  let sigBytes: Uint8Array;
  try {
    sigBytes = base64UrlToBytes(payload.sig);
  } catch {
    return { ok: false, reason: "invalid_signature" };
  }
  if (sigBytes.length !== 64) return { ok: false, reason: "invalid_signature" };

  const message = contactInviteSignMessage(payload);
  const validSig = verifyEd25519(latest.signed.list.uskPublic, message, sigBytes);
  if (!validSig) return { ok: false, reason: "invalid_signature" };

  return { ok: true, payload, verifiedVersion: verified.version };
}

/** Parse, verify against KT, store each device's dk (newest-wins), and open/ensure the conversation. */
export async function acceptContactInvite(
  rawInput: string | ContactInvitePayloadV1,
  deps: AcceptContactInviteDeps,
): Promise<AcceptContactInviteResult> {
  const payload =
    typeof rawInput === "string"
      ? (() => {
          const parsed = parseContactInviteLink(rawInput);
          return parsed.ok ? parsed.payload : parsed;
        })()
      : rawInput;
  if ("ok" in payload && payload.ok === false) return payload;
  const invite = payload as ContactInvitePayloadV1;

  if (deps.localUserId && invite.userId === deps.localUserId) {
    return { ok: false, reason: "self_invite" };
  }

  const verified = await verifyContactInvite(invite, deps);
  if (!verified.ok) return verified;

  let storedDevices = 0;
  for (const d of invite.devices) {
    const stored = await deps.rememberPeerDeliveryKey(d.deviceId, d.dk, invite.issuedAt);
    if (stored) storedDevices += 1;
  }

  if (deps.ensureConversation) {
    await deps.ensureConversation({
      userId: invite.userId,
      serverDomain: invite.serverDomain,
      primaryDeviceId: invite.devices[0]!.deviceId,
    });
  }

  return {
    ok: true,
    userId: invite.userId,
    serverDomain: invite.serverDomain,
    storedDevices,
    payload: invite,
  };
}
