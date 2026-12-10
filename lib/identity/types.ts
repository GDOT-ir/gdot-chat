/**
 * Device list v2 — the signed, hash-chained list of an account's devices
 * (Phase 1 identity design, docs on the architecture Page / phase-1 plan §1).
 *
 * The canonical byte format lives in `codec.ts` (TS) and
 * `server/GdotChat.Application/Identity/DeviceListCodec.cs` (C#); both are locked by
 * `test-vectors/identity/device-list-v2.json`.
 */

/** Where a device's DSK (P-256 device-signing key) lives. Wire values are fixed forever. */
export type HwLevel = "SE" | "STRONGBOX" | "TEE" | "SOFTWARE";
export type DeviceState = "PENDING" | "ACTIVE";
export type RemovalReason = "VETO" | "REVOKE";
export type SignerKind = "MIK" | "DSK" | "DSK2";
/** Phase 2 round 9 — approval policies live inside the signed list (list format 2). */
export type AddMode = "pending" | "cosign";
export type RemoveByDevices = "off" | "cosign";

export const HW_LEVEL_CODES: Record<HwLevel, number> = { SE: 1, STRONGBOX: 2, TEE: 3, SOFTWARE: 4 };
export const DEVICE_STATE_CODES: Record<DeviceState, number> = { PENDING: 1, ACTIVE: 2 };
export const REMOVAL_REASON_CODES: Record<RemovalReason, number> = { VETO: 1, REVOKE: 2 };
export const SIGNER_KIND_CODES: Record<SignerKind, number> = { MIK: 1, DSK: 2, DSK2: 3 };
export const ADD_MODE_CODES: Record<AddMode, number> = { pending: 1, cosign: 2 };
export const REMOVE_BY_DEVICES_CODES: Record<RemoveByDevices, number> = { off: 1, cosign: 2 };
export const DSK_CERT_KIND_CODES = { MIK: 1, ENDORSED: 2 } as const;

/**
 * How a device's DSK is certified:
 *  - MIK: Ed25519 signature by the master identity key over `dskCertMessage(...)`.
 *  - ENDORSED: P-256 signature by the DSK of another (ACTIVE) device of the same list over
 *    `dskEndorseMessage(...)`; that device's own cert must chain to the MIK.
 */
export type DskCert =
  | { kind: "MIK"; sig: Uint8Array }
  | { kind: "ENDORSED"; endorserDeviceId: string; sig: Uint8Array };

export type DeviceEntry = {
  /** Lower-case RFC 4122 UUID; encoded as 16 bytes in string (big-endian) order. */
  deviceId: string;
  /** libsignal identity public key, 33 bytes, DJB form (leading 0x05). */
  identityKey: Uint8Array;
  /** P-256 device-signing key, 65 bytes, uncompressed SEC1 (leading 0x04). */
  dskPublic: Uint8Array;
  dskCert: DskCert;
  hwLevel: HwLevel;
  state: DeviceState;
  addedInVersion: number;
  /** Unix ms; required for PENDING (time-based activation), optional for ACTIVE. */
  activatesAt: number | null;
  /** Device name encrypted to the account's own devices (opaque here), 0..256 bytes. */
  encName: Uint8Array;
};

export type RemovedEntry = { deviceId: string; reason: RemovalReason };

/**
 * Who may add and remove devices (round 9). Enforced by the server's and every client's list
 * validator, so contacts and the server hold a list to the policy it carried before the change.
 *  - pendingWindowHours 24..168: wait before a new device linked by ONE device becomes active.
 *  - addMode "cosign": every add needs two active devices (or the recovery code); no pending path.
 *  - removeByDevices "cosign": two other active devices may remove a third (never a signer).
 * Making it stricter takes one active device; making it weaker takes the recovery code (MIK).
 */
export type DevicePolicy = { pendingWindowHours: number; addMode: AddMode; removeByDevices: RemoveByDevices };
export const MIN_PENDING_WINDOW_HOURS = 24;
export const MAX_PENDING_WINDOW_HOURS = 168;
export const DEFAULT_POLICY: DevicePolicy = { pendingWindowHours: 48, addMode: "pending", removeByDevices: "off" };

export type DeviceList = {
  accountId: string;
  version: number;
  /** listHash of the previous version; 32 zero bytes for version 1. */
  prevHash: Uint8Array;
  /** Unix ms (server-acknowledged time). */
  issuedAt: number;
  mikPublic: Uint8Array;
  uskPublic: Uint8Array;
  uskCertSig: Uint8Array;
  policy: DevicePolicy;
  devices: DeviceEntry[];
  removed: RemovedEntry[];
};

export type ListSigner =
  | { kind: "MIK" }
  | { kind: "DSK"; deviceId: string }
  | { kind: "DSK2"; deviceIdA: string; deviceIdB: string };

export type SignedDeviceList = {
  /** The canonical body bytes exactly as signed and hashed. */
  body: Uint8Array;
  /** Decoded body (decoding validates it). */
  list: DeviceList;
  signer: ListSigner;
  /** One 64-byte signature (MIK: Ed25519, DSK: P-256 r||s) or two for DSK2 (A then B). */
  sigs: Uint8Array[];
};

/** Codec limits — identical in C#. */
/** 2 = list v2 with the policy block (Phase 2 round 9); v1 lists are no longer accepted. */
export const DEVICE_LIST_FORMAT_VERSION = 2;
export const SIGNED_DEVICE_LIST_FORMAT_VERSION = 1;
export const MAX_DEVICES = 64;
export const MAX_REMOVED = 64;
export const MAX_ENC_NAME = 256;
export const MAX_BODY_BYTES = 65_536;
/** u64 / i64 fields must fit in a JS safe integer so both languages agree exactly. */
export const MAX_SAFE = Number.MAX_SAFE_INTEGER;

export const IDENTITY_KEY_LEN = 33;
export const DSK_PUBLIC_LEN = 65;
export const ED25519_PUBLIC_LEN = 32;
export const SIG_LEN = 64;
export const HASH_LEN = 32;

/** Stable error codes — the same strings are produced by the C# codec. */
export type DeviceListErrorCode =
  | "TRUNCATED"
  | "TRAILING_BYTES"
  | "UNKNOWN_FORMAT_VERSION"
  | "BAD_LENGTH"
  | "TOO_MANY"
  | "BAD_ENUM"
  | "BAD_FLAG"
  | "NOT_CANONICAL_ORDER"
  | "DUPLICATE_ID"
  | "BAD_KEY_PREFIX"
  | "BAD_VALUE";

export class DeviceListFormatError extends Error {
  constructor(
    readonly code: DeviceListErrorCode,
    detail: string,
  ) {
    super(`${code}: ${detail}`);
    this.name = "DeviceListFormatError";
  }
}
