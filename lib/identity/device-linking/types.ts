import type { AccountsApi, DeviceBundlePayload } from "@/lib/api/accounts-api";
import type { AuthResult } from "@/lib/api/api-types";
import type { CosignRequestDto, LinkSessionDto, LinkSessionsApi } from "@/lib/api/link-sessions-api";
import type { PreparedDevice } from "../account-setup";
import { concatBytes, utf8, uuidToBytes } from "../bytes";
import type { DeviceKeys } from "../device-list";
import type { IDeviceListStore } from "../device-list-store";
import type { ContactTrustEntry } from "../device-linking-types";
import type { HardwareKeys } from "../hardware-keys";
import type { OwnIdentity } from "../own-identity-store";
import { samePolicy } from "../transition";
import { HW_LEVEL_CODES, type DeviceEntry, type DeviceList, type HwLevel, type SignedDeviceList } from "../types";

export const LINK_QR_PREFIX = "gdot-link:v1:";
/** Round 4: "gdot-link:v2:{server tag}:{v1 fields}". */
export const LINK_QR_PREFIX_V2 = "gdot-link:v2:";
/** Default name until the user renames it (round 4 decision 3: the phone model). */
export const FALLBACK_LINKED_DEVICE_NAME = "New device";

export const HW_BY_CODE: Record<number, HwLevel> = Object.fromEntries(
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

export type LinkQr = {
  linkId: string;
  secret: Uint8Array;
  ephemeralPublic: Uint8Array;
  fingerprint: Uint8Array;
  /** Suggested device name (the phone model), shown to the approver; optional. */
  name: string | null;
};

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

export type PollOutcome =
  | { status: "waiting" | "cosign_pending" }
  | { status: "approved"; userId: string; sealed: Uint8Array };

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

export type ScannedLink = { qr: LinkQr; session: LinkSessionDto; keys: DeviceKeys; safetyCode: string };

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

export type CosignCheck = { request: CosignRequestDto; newDevice: DeviceEntry; firstDeviceId: string };

export type UskRotatedEvent = { oldUskPublic: Uint8Array | null; newUskPublic: Uint8Array; listVersion: number };

export type PendingUskReconcileResult =
  | { outcome: "none" }
  | { outcome: "deferred" }
  | { outcome: "promoted"; own: OwnIdentity; event: UskRotatedEvent }
  | { outcome: "already-current" }
  | { outcome: "discarded" };

export type PolicyDeps = Pick<ApproverDeps, "accountsApi" | "own" | "deviceListStore" | "now" | "hardwareKeys"> & {
  submit: Pick<AccountsApi, "submitDeviceList">;
};

/** What the first device sends the others over the own-device Signal channel (never the server). */
export type RemovalCosignRequest = {
  requestId: string;
  targetDeviceId: string;
  firstDeviceId: string;
  draftBodyBase64: string;
  firstSignatureBase64: string;
};

/** Registered and seen by a device before it shows a removal request. */
export type RemovalCosignCheck = {
  request: RemovalCosignRequest;
  targetDeviceId: string;
  firstDeviceId: string;
  draft: DeviceList;
  prev: SignedDeviceList;
};

export type RemovalDeps = Pick<ApproverDeps, "accountsApi" | "own" | "hardwareKeys" | "now">;

export function encodeEntryKey(e: DeviceEntry): Uint8Array {
  return concatBytes(
    uuidToBytes(e.deviceId),
    e.identityKey,
    e.dskPublic,
    new Uint8Array([HW_LEVEL_CODES[e.hwLevel], e.state === "ACTIVE" ? 2 : 1]),
    utf8(String(e.activatesAt ?? "")),
    e.encName,
  );
}

export { samePolicy };
export type { ContactTrustEntry, DeviceBundlePayload };
