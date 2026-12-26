/**
 * E2EE group state control payloads carried inside existing 1:1 Signal and
 * Sender Key sessions (never readable by home or peer servers).
 *
 * - `member_profile`: self-attested username + server domain for one member.
 *   Receivers MUST verify `payload.userId === senderUserId`.
 * - `group_metadata`: group title set by an active admin.
 *   Receivers MUST verify sender is an active admin on the verified membership chain.
 */
import { isValidUsername, normalizeUsername } from "@/lib/auth/username";
import { base64ToBytes } from "@/lib/crypto/encoding";
import { DELIVERY_ACCESS_KEY_BYTES } from "@/lib/crypto/sealed-sender";
import { normalizeServerDomain } from "@/lib/federation/handle-parser";

export const GROUP_TITLE_MAX_CHARS = 100;
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F-\u009F]/g;
const PLACEHOLDER_NAME_RE = /^[0-9a-f]{8}(?:@[a-z0-9.-]+)?$/i;

export type MemberUsernameSource =
  | "placeholder"
  | "self_e2ee"
  | "kt_verified"
  | "kt_failed";

export type MemberProfileWire = {
  v: 1;
  t: "member_profile";
  groupId: string;
  userId: string;
  username: string;
  serverDomain?: string | null;
  updatedAt: number;
};

export type GroupMetadataWire = {
  v: 1;
  t: "group_metadata";
  groupId: string;
  name: string;
  updatedAt: number;
};

export type GroupDeliveryKeyWire = {
  v: 1;
  t: "group_delivery_key";
  groupId: string;
  keyBase64: string;
  updatedAt: number;
};

export type PeerDeliveryKeyWire = {
  v: 1;
  t: "peer_delivery_key";
  groupId: string;
  userId: string;
  deviceId: string;
  keyBase64: string;
  updatedAt: number;
};

function isPositiveInt(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && Number.isInteger(v) && v > 0;
}

function isNonEmptyId(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0 && v.length <= 128;
}

/**
 * Strip ASCII/C1 control characters, collapse whitespace, trim, and enforce 1..100 chars.
 * Returns null if the resulting title is empty or exceeds the cap.
 */
export function sanitizeGroupTitle(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(CONTROL_CHARS_RE, "").replace(/\s+/g, " ").trim();
  if (cleaned.length === 0 || cleaned.length > GROUP_TITLE_MAX_CHARS) return null;
  return cleaned;
}

/** True when `username` is empty, the raw 8-char userId prefix, or `<8hex>@<domain>`. */
export function isPlaceholderUsername(
  username: string | null | undefined,
  userId?: string | null,
): boolean {
  const trimmed = (username ?? "").trim();
  if (!trimmed) return true;
  if (userId && trimmed.toLowerCase() === userId.slice(0, 8).toLowerCase()) return true;
  return PLACEHOLDER_NAME_RE.test(trimmed);
}

/** True when `source` represents an E2EE-authenticated profile state that server sync must not downgrade. */
export function isProtectedUsernameSource(
  source: MemberUsernameSource | null | undefined,
): boolean {
  return source === "self_e2ee" || source === "kt_verified" || source === "kt_failed";
}

export function serializeMemberProfile(args: {
  groupId: string;
  userId: string;
  username: string;
  serverDomain?: string | null;
  updatedAt: number;
}): string {
  const username = normalizeUsername(args.username);
  if (!isValidUsername(username)) {
    throw new Error("Invalid member_profile username");
  }
  if (!isPositiveInt(args.updatedAt)) {
    throw new Error("Invalid member_profile updatedAt");
  }
  const serverDomain = normalizeServerDomain(args.serverDomain ?? null);
  const wire: MemberProfileWire = {
    v: 1,
    t: "member_profile",
    groupId: args.groupId,
    userId: args.userId,
    username,
    ...(serverDomain ? { serverDomain } : {}),
    updatedAt: args.updatedAt,
  };
  return JSON.stringify(wire);
}

export function parseMemberProfile(plaintext: string): MemberProfileWire | null {
  if (!plaintext.trim().startsWith("{")) return null;
  let j: Partial<MemberProfileWire>;
  try {
    j = JSON.parse(plaintext) as Partial<MemberProfileWire>;
  } catch {
    return null;
  }
  if (j.v !== 1 || j.t !== "member_profile") return null;
  if (!isNonEmptyId(j.groupId) || !isNonEmptyId(j.userId)) return null;
  if (typeof j.username !== "string") return null;
  const normalized = normalizeUsername(j.username);
  if (!isValidUsername(normalized)) return null;
  if (!isPositiveInt(j.updatedAt)) return null;
  let serverDomain: string | null = null;
  if (j.serverDomain !== undefined && j.serverDomain !== null) {
    if (typeof j.serverDomain !== "string") return null;
    serverDomain = normalizeServerDomain(j.serverDomain);
    if (!serverDomain) return null;
  }
  return {
    v: 1,
    t: "member_profile",
    groupId: j.groupId.trim(),
    userId: j.userId.trim(),
    username: normalized,
    ...(serverDomain ? { serverDomain } : {}),
    updatedAt: j.updatedAt,
  };
}

export function serializeGroupMetadata(args: {
  groupId: string;
  name: string;
  updatedAt: number;
}): string {
  const name = sanitizeGroupTitle(args.name);
  if (!name) {
    throw new Error("Invalid group_metadata name");
  }
  if (!isPositiveInt(args.updatedAt)) {
    throw new Error("Invalid group_metadata updatedAt");
  }
  const wire: GroupMetadataWire = {
    v: 1,
    t: "group_metadata",
    groupId: args.groupId,
    name,
    updatedAt: args.updatedAt,
  };
  return JSON.stringify(wire);
}

export function parseGroupMetadata(plaintext: string): GroupMetadataWire | null {
  if (!plaintext.trim().startsWith("{")) return null;
  let j: Partial<GroupMetadataWire>;
  try {
    j = JSON.parse(plaintext) as Partial<GroupMetadataWire>;
  } catch {
    return null;
  }
  if (j.v !== 1 || j.t !== "group_metadata") return null;
  if (!isNonEmptyId(j.groupId)) return null;
  const name = sanitizeGroupTitle(j.name);
  if (!name) return null;
  if (!isPositiveInt(j.updatedAt)) return null;
  return {
    v: 1,
    t: "group_metadata",
    groupId: j.groupId.trim(),
    name,
    updatedAt: j.updatedAt,
  };
}

export function fallbackGroupTitle(groupId: string): string {
  return `Group ${groupId.slice(0, 8)}`;
}

export function formatGroupMemberFallback(
  userId: string,
  serverDomain?: string | null,
): string {
  const short = userId.slice(0, 8);
  const dom = normalizeServerDomain(serverDomain ?? null);
  return dom ? `${short}@${dom}` : short;
}

export function serializeGroupDeliveryKey(args: {
  groupId: string;
  keyBase64: string;
  updatedAt: number;
}): string {
  if (!isNonEmptyId(args.groupId)) throw new Error("Invalid group_delivery_key groupId");
  if (typeof args.keyBase64 !== "string" || args.keyBase64.length === 0) {
    throw new Error("Invalid group_delivery_key keyBase64");
  }
  const raw = base64ToBytes(args.keyBase64);
  if (raw.length !== DELIVERY_ACCESS_KEY_BYTES) {
    throw new Error("group_delivery_key must be 16 bytes");
  }
  if (!isPositiveInt(args.updatedAt)) throw new Error("Invalid group_delivery_key updatedAt");
  const wire: GroupDeliveryKeyWire = {
    v: 1,
    t: "group_delivery_key",
    groupId: args.groupId.trim(),
    keyBase64: args.keyBase64,
    updatedAt: args.updatedAt,
  };
  return JSON.stringify(wire);
}

export function parseGroupDeliveryKey(plaintext: string): GroupDeliveryKeyWire | null {
  if (!plaintext.trim().startsWith("{")) return null;
  let j: Partial<GroupDeliveryKeyWire>;
  try {
    j = JSON.parse(plaintext) as Partial<GroupDeliveryKeyWire>;
  } catch {
    return null;
  }
  if (j.v !== 1 || j.t !== "group_delivery_key") return null;
  if (!isNonEmptyId(j.groupId)) return null;
  if (typeof j.keyBase64 !== "string" || j.keyBase64.length === 0 || j.keyBase64.length > 64) return null;
  try {
    if (base64ToBytes(j.keyBase64).length !== DELIVERY_ACCESS_KEY_BYTES) return null;
  } catch {
    return null;
  }
  if (!isPositiveInt(j.updatedAt)) return null;
  return {
    v: 1,
    t: "group_delivery_key",
    groupId: j.groupId.trim(),
    keyBase64: j.keyBase64,
    updatedAt: j.updatedAt,
  };
}

export function serializePeerDeliveryKey(args: {
  groupId: string;
  userId: string;
  deviceId: string;
  keyBase64: string;
  updatedAt: number;
}): string {
  if (!isNonEmptyId(args.groupId)) throw new Error("Invalid peer_delivery_key groupId");
  if (!isNonEmptyId(args.userId)) throw new Error("Invalid peer_delivery_key userId");
  if (!isNonEmptyId(args.deviceId)) throw new Error("Invalid peer_delivery_key deviceId");
  if (typeof args.keyBase64 !== "string" || args.keyBase64.length === 0) {
    throw new Error("Invalid peer_delivery_key keyBase64");
  }
  const raw = base64ToBytes(args.keyBase64);
  if (raw.length !== DELIVERY_ACCESS_KEY_BYTES) {
    throw new Error("peer_delivery_key must be 16 bytes");
  }
  if (!isPositiveInt(args.updatedAt)) throw new Error("Invalid peer_delivery_key updatedAt");
  const wire: PeerDeliveryKeyWire = {
    v: 1,
    t: "peer_delivery_key",
    groupId: args.groupId.trim(),
    userId: args.userId.trim(),
    deviceId: args.deviceId.trim(),
    keyBase64: args.keyBase64,
    updatedAt: args.updatedAt,
  };
  return JSON.stringify(wire);
}

export function parsePeerDeliveryKey(plaintext: string): PeerDeliveryKeyWire | null {
  if (!plaintext.trim().startsWith("{")) return null;
  let j: Partial<PeerDeliveryKeyWire>;
  try {
    j = JSON.parse(plaintext) as Partial<PeerDeliveryKeyWire>;
  } catch {
    return null;
  }
  if (j.v !== 1 || j.t !== "peer_delivery_key") return null;
  if (!isNonEmptyId(j.groupId) || !isNonEmptyId(j.userId) || !isNonEmptyId(j.deviceId)) return null;
  if (typeof j.keyBase64 !== "string" || j.keyBase64.length === 0 || j.keyBase64.length > 64) return null;
  try {
    if (base64ToBytes(j.keyBase64).length !== DELIVERY_ACCESS_KEY_BYTES) return null;
  } catch {
    return null;
  }
  if (!isPositiveInt(j.updatedAt)) return null;
  return {
    v: 1,
    t: "peer_delivery_key",
    groupId: j.groupId.trim(),
    userId: j.userId.trim(),
    deviceId: j.deviceId.trim(),
    keyBase64: j.keyBase64,
    updatedAt: j.updatedAt,
  };
}
