import { base64ToBytes } from "@/lib/crypto/encoding";
import {
  PROFILE_KEY_BYTES,
  PROFILE_PHOTO_MAX_BLOB_BYTES,
  PROFILE_PREVIEW_MAX_BYTES,
} from "@/lib/crypto/profile-photo-crypto";
import { normalizeServerDomain } from "@/lib/federation/handle-parser";
import { MEDIA_GCM_TAG_BYTES, MEDIA_NONCE_PREFIX_BYTES } from "@/lib/protocol/payload";

export const PROFILE_CONTROL_TYPE = "gdot.profile.v1";
export const OWN_PROFILE_SYNC_TYPE = "gdot.own.profile.v1";

export type ProfileVisibility =
  | "nobody"
  | "chats"
  | "chats_and_groups"
  | "chats_groups_requests";

export const PROFILE_VISIBILITY_ORDER: readonly ProfileVisibility[] = [
  "nobody",
  "chats",
  "chats_and_groups",
  "chats_groups_requests",
] as const;

export const DEFAULT_PROFILE_VISIBILITY: ProfileVisibility = "chats_and_groups";

/** Returns true if moving from `prev` to `next` narrows who can see the profile (requiring key rotation). */
export function isVisibilityNarrower(prev: ProfileVisibility, next: ProfileVisibility): boolean {
  return PROFILE_VISIBILITY_ORDER.indexOf(next) < PROFILE_VISIBILITY_ORDER.indexOf(prev);
}

export function isProfileVisibility(v: unknown): v is ProfileVisibility {
  return (
    v === "nobody" ||
    v === "chats" ||
    v === "chats_and_groups" ||
    v === "chats_groups_requests"
  );
}

export interface ProfilePhotoDescriptor {
  blobId: string;
  sha256: string;
  size: number;
  preview?: string | null;
  serverDomain?: string | null;
  downloadToken?: string | null;
}

/**
 * Hidden E2EE control message carrying the sender's encrypted profile key/photo/name
 * and/or separate PIR online-status slot/key/rev/domain.
 * Profile removal sets `key: null`; status removal sets `statusKey: null, statusSlotIndex: null`.
 */
export interface ProfileControlPayload {
  type: typeof PROFILE_CONTROL_TYPE;
  rev: number;
  dev: string;
  versionId?: string;
  key?: string | null;
  photo?: ProfilePhotoDescriptor | null;
  name?: string | null;
  statusRev?: number;
  statusSlotIndex?: number | null;
  statusKey?: string | null;
  statusServerDomain?: string | null;
}

/**
 * Own-device-only control message syncing profile settings, key, photo pointer, and local display name
 * between active devices of the same account.
 */
export interface OwnProfileSyncPayload {
  type: typeof OWN_PROFILE_SYNC_TYPE;
  rev: number;
  dev: string;
  visibility: ProfileVisibility;
  shareName: boolean;
  displayName?: string;
  versionId?: string | null;
  key: string | null;
  photo?: ProfilePhotoDescriptor | null;
  /** Optional userId that was just blocked/unblocked on another own device so every device stays aligned. */
  blockedUserId?: string;
  unblockedUserId?: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PREVIEW_B64_LEN = Math.ceil(((PROFILE_PREVIEW_MAX_BYTES + MEDIA_NONCE_PREFIX_BYTES + MEDIA_GCM_TAG_BYTES) * 4) / 3) + 8;
const MAX_NAME_B64_LEN = 512;
const MAX_CONTROL_JSON_CHARS = 16 * 1024;
const MAX_STATUS_SLOT_INDEX = 0x7fffffff;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isPositiveRev(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
}

function isValidSlotIndex(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= MAX_STATUS_SLOT_INDEX;
}

function isUuid(v: unknown): v is string {
  return typeof v === "string" && UUID_RE.test(v);
}

function isBase64OfExactBytes(v: unknown, expectedBytes: number): v is string {
  if (typeof v !== "string" || v.length === 0 || v.length > expectedBytes * 2 + 8) return false;
  try {
    return base64ToBytes(v).length === expectedBytes;
  } catch {
    return false;
  }
}

function parsePhotoDescriptor(raw: unknown): ProfilePhotoDescriptor | null {
  if (!isRecord(raw)) return null;
  if (!isUuid(raw.blobId)) return null;
  if (!isBase64OfExactBytes(raw.sha256, 32)) return null;
  if (
    typeof raw.size !== "number" ||
    !Number.isSafeInteger(raw.size) ||
    raw.size < MEDIA_NONCE_PREFIX_BYTES + MEDIA_GCM_TAG_BYTES + 1 ||
    raw.size > PROFILE_PHOTO_MAX_BLOB_BYTES
  ) {
    return null;
  }
  const out: ProfilePhotoDescriptor = {
    blobId: raw.blobId,
    sha256: raw.sha256,
    size: raw.size,
  };
  if (raw.preview !== undefined && raw.preview !== null) {
    if (typeof raw.preview !== "string" || raw.preview.length === 0 || raw.preview.length > MAX_PREVIEW_B64_LEN) {
      return null;
    }
    out.preview = raw.preview;
  }
  if (raw.serverDomain !== undefined && raw.serverDomain !== null) {
    if (typeof raw.serverDomain !== "string") return null;
    const norm = normalizeServerDomain(raw.serverDomain);
    if (!norm) return null;
    out.serverDomain = norm;
  }
  if (raw.downloadToken !== undefined && raw.downloadToken !== null) {
    if (typeof raw.downloadToken !== "string" || raw.downloadToken.length === 0 || raw.downloadToken.length > 512) {
      return null;
    }
    out.downloadToken = raw.downloadToken;
  }
  return out;
}

function parseStatusFields(
  raw: Record<string, unknown>,
): Pick<ProfileControlPayload, "statusRev" | "statusSlotIndex" | "statusKey" | "statusServerDomain"> | null {
  const hasAny =
    raw.statusRev !== undefined ||
    raw.statusSlotIndex !== undefined ||
    raw.statusKey !== undefined ||
    raw.statusServerDomain !== undefined;
  if (!hasAny) return {};

  if (!isPositiveRev(raw.statusRev)) return null;

  if (raw.statusSlotIndex === null && raw.statusKey === null) {
    if (raw.statusServerDomain !== undefined && raw.statusServerDomain !== null) return null;
    return {
      statusRev: raw.statusRev,
      statusSlotIndex: null,
      statusKey: null,
    };
  }

  if (!isValidSlotIndex(raw.statusSlotIndex)) return null;
  if (!isBase64OfExactBytes(raw.statusKey, PROFILE_KEY_BYTES)) return null;

  const out: Pick<ProfileControlPayload, "statusRev" | "statusSlotIndex" | "statusKey" | "statusServerDomain"> = {
    statusRev: raw.statusRev,
    statusSlotIndex: raw.statusSlotIndex,
    statusKey: raw.statusKey,
  };
  if (raw.statusServerDomain !== undefined && raw.statusServerDomain !== null) {
    if (typeof raw.statusServerDomain !== "string") return null;
    const norm = normalizeServerDomain(raw.statusServerDomain);
    if (!norm) return null;
    out.statusServerDomain = norm;
  } else if (raw.statusServerDomain === null) {
    out.statusServerDomain = null;
  }
  return out;
}

export function serializeProfileControl(payload: ProfileControlPayload): string {
  const json = JSON.stringify(payload);
  if (json.length > MAX_CONTROL_JSON_CHARS) {
    throw new Error("profile control payload exceeds size limit");
  }
  return json;
}

export function parseProfileControl(plaintext: string): ProfileControlPayload | null {
  const s = plaintext.trim();
  if (s.length === 0 || s.length > MAX_CONTROL_JSON_CHARS || !s.startsWith("{") || !s.includes(PROFILE_CONTROL_TYPE)) {
    return null;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(s);
  } catch {
    return null;
  }
  if (!isRecord(raw) || raw.type !== PROFILE_CONTROL_TYPE) return null;
  if (!isPositiveRev(raw.rev) || !isUuid(raw.dev)) return null;

  const statusFields = parseStatusFields(raw);
  if (!statusFields) return null;
  const hasStatus = statusFields.statusRev !== undefined;
  const hasProfile = raw.key !== undefined;
  if (!hasProfile && !hasStatus) return null;

  const out: ProfileControlPayload = {
    type: PROFILE_CONTROL_TYPE,
    rev: raw.rev,
    dev: raw.dev,
    ...statusFields,
  };

  if (hasProfile) {
    if (raw.key === null) {
      out.key = null;
    } else {
      if (!isBase64OfExactBytes(raw.key, PROFILE_KEY_BYTES)) return null;
      if (!isUuid(raw.versionId)) return null;

      let photo: ProfilePhotoDescriptor | null = null;
      if (raw.photo !== undefined && raw.photo !== null) {
        photo = parsePhotoDescriptor(raw.photo);
        if (!photo) return null;
      }

      let name: string | null = null;
      if (raw.name !== undefined && raw.name !== null) {
        if (typeof raw.name !== "string" || raw.name.length === 0 || raw.name.length > MAX_NAME_B64_LEN) {
          return null;
        }
        name = raw.name;
      }

      out.versionId = raw.versionId;
      out.key = raw.key;
      out.photo = photo;
      out.name = name;
    }
  }

  return out;
}

export function serializeOwnProfileSync(payload: OwnProfileSyncPayload): string {
  const json = JSON.stringify(payload);
  if (json.length > MAX_CONTROL_JSON_CHARS) {
    throw new Error("own profile sync payload exceeds size limit");
  }
  return json;
}

export function parseOwnProfileSync(plaintext: string): OwnProfileSyncPayload | null {
  const s = plaintext.trim();
  if (s.length === 0 || s.length > MAX_CONTROL_JSON_CHARS || !s.startsWith("{") || !s.includes(OWN_PROFILE_SYNC_TYPE)) {
    return null;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(s);
  } catch {
    return null;
  }
  if (!isRecord(raw) || raw.type !== OWN_PROFILE_SYNC_TYPE) return null;
  if (!isPositiveRev(raw.rev) || !isUuid(raw.dev)) return null;
  if (!isProfileVisibility(raw.visibility) || typeof raw.shareName !== "boolean") return null;

  let key: string | null = null;
  if (raw.key !== null) {
    if (!isBase64OfExactBytes(raw.key, PROFILE_KEY_BYTES)) return null;
    key = raw.key;
  }
  let photo: ProfilePhotoDescriptor | null = null;
  if (raw.photo !== undefined && raw.photo !== null) {
    photo = parsePhotoDescriptor(raw.photo);
    if (!photo) return null;
  }
  let versionId: string | null = null;
  if (raw.versionId !== undefined && raw.versionId !== null) {
    if (!isUuid(raw.versionId)) return null;
    versionId = raw.versionId;
  }

  const out: OwnProfileSyncPayload = {
    type: OWN_PROFILE_SYNC_TYPE,
    rev: raw.rev,
    dev: raw.dev,
    visibility: raw.visibility,
    shareName: raw.shareName,
    versionId,
    key,
    photo,
  };
  if (typeof raw.displayName === "string") {
    out.displayName = raw.displayName.slice(0, 128);
  }
  if (isUuid(raw.blockedUserId)) out.blockedUserId = raw.blockedUserId;
  if (isUuid(raw.unblockedUserId)) out.unblockedUserId = raw.unblockedUserId;
  return out;
}

/**
 * Deterministic version comparison matching TimerPayload:
 * higher `rev` wins; ties are broken by higher `dev` string.
 */
export function isNewerProfileRevision(
  incoming: { rev: number; dev: string },
  current: { rev: number; dev?: string | null } | null,
): boolean {
  if (!current || current.rev <= 0) return true;
  if (incoming.rev > current.rev) return true;
  if (incoming.rev < current.rev) return false;
  const curDev = current.dev ?? "";
  return incoming.dev > curDev;
}
