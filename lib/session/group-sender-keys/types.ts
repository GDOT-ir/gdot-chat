import type { GroupsApi } from "@/lib/api/groups-api";
import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import type { SignalCryptoProvider } from "@/lib/crypto/signal-crypto-provider";
import type { SqlSignalCryptoStores } from "@/lib/crypto/sql-signal-crypto-stores";
import type { IGroupStore } from "@/lib/db/group-store";
import type { IMessageStore } from "@/lib/db/message-store";
import type { ISenderKeyStore } from "@/lib/db/sender-key-store";
import type { Clock } from "@/lib/session/inbound/constants";
import type { SealedSenderService } from "@/lib/session/sealed-sender-service";
import type { SenderKeyShareLog } from "@/lib/session/sender-key-share-log";

export type DistributeFn = (args: {
  recipientUserId: string;
  recipientDeviceId: string;
  plaintext: string;
}) => Promise<void>;

export type ListMemberDevicesFn = (
  userId: string,
) => Promise<{ deviceId: string }[]>;

/**
 * Who authenticated a control plaintext, and over which channel.
 * `direct` = pairwise Signal session (the only channel allowed to carry
 * sender-key distributions / requests); `group` = Sender Keys fan-out.
 */
export type ControlChannel = "direct" | "group";

export type ControlPlaintextContext = {
  senderUserId: string;
  senderDeviceId: string;
  channel: ControlChannel;
  /** Server-attested groupId when channel === 'group' (cross-group replay check). */
  groupId?: string;
};

export type ControlIngestOutcome =
  | { consumed: false }
  | {
      consumed: true;
      kind: "distribution";
      accepted: boolean;
      reason?: SenderKeyRejectReason;
    }
  | {
      consumed: true;
      kind: "request";
      replied: boolean;
      reason?: SenderKeyRejectReason;
    }
  | {
      consumed: true;
      kind: "member_profile";
      accepted: boolean;
      reason?: SenderKeyRejectReason;
    }
  | {
      consumed: true;
      kind: "group_metadata";
      accepted: boolean;
      reason?: SenderKeyRejectReason;
    }
  | {
      consumed: true;
      kind: "group_delivery_key";
      accepted: boolean;
      reason?: SenderKeyRejectReason;
    }
  | {
      consumed: true;
      kind: "peer_delivery_key";
      accepted: boolean;
      reason?: SenderKeyRejectReason;
    };

export type SenderKeyRejectReason =
  | "no_context"
  | "unsupported_version"
  | "wrong_channel"
  | "sender_mismatch"
  | "sender_not_member"
  | "self_not_member"
  | "own_key"
  | "conflicting_key"
  | "rate_limited"
  | "not_reviewed"
  | "sender_quarantined"
  | "not_admin"
  | "stale_update"
  | "group_mismatch"
  | "sender_blocked";

export type SecurityEventLogFn = (event: {
  kind: "sender_key_distribution" | "sender_key_request" | "group_ciphertext" | "member_profile" | "group_metadata" | "group_delivery_key" | "peer_delivery_key";
  groupId?: string;
  reason: string;
}) => void;

export type GroupSenderKeyServiceDeps = {
  store: ISenderKeyStore;
  groupStore: IGroupStore;
  groupsApi: GroupsApi;
  localUserId: string;
  localDeviceId: string;
  /** When this returns a message, group sends are refused (strict unverified-member setting). */
  assertCanSend?: (groupId: string) => Promise<string | null>;
  /** Return false to skip sharing the sender key with that user (same setting, before review). */
  shouldShareWith?: (groupId: string, userId: string) => Promise<boolean>;
  distribute: DistributeFn;
  listMemberDevices: ListMemberDevicesFn;
  clock?: Clock;
  messageStore?: IMessageStore;
  resolveUsername?: (userId: string) => Promise<string | null>;
  /** E2EE member_profile: local account username to self-attest to group peers. */
  localUsername?: () => Promise<string | null>;
  /** E2EE member_profile: optional local server domain for federated peers. */
  localServerDomain?: () => Promise<string | null>;
  /** Notify listeners when E2EE group title / member profile changed locally. */
  onGroupStateChanged?: (groupId: string) => void;
  /** SEC-89: invoked whenever a valid group delivery key is accepted or published so waiting messages flush sealed. */
  onDeliveryKeyAvailable?: (groupId: string) => void;
  /** FEAT-47: optional override for reading own 1:1 delivery access key (defaults to sealedSender.getOwnDeliveryKeyBase64). */
  getOwnDeliveryKey?: () => Promise<string | null>;
  /** FEAT-47: optional blocked-sender guard before storing a peer 1:1 delivery key received via a group. */
  isBlockedSender?: (sender: { senderUserId?: string; senderDeviceId?: string }) => Promise<boolean>;
  /** FEAT-47: optional override sink for accepted peer_delivery_key payloads (defaults to sealedSender.rememberPeerDeliveryKey). */
  onPeerDeliveryKey?: (args: {
    groupId: string;
    userId: string;
    deviceId: string;
    keyBase64: string;
    updatedAt: number;
  }) => Promise<boolean>;
  /**
   * Re-sync one group's membership from the server (GroupSyncService).
   * Used when a control message names a sender we don't (yet) know as a member,
   * e.g. a distribution that arrives before our own sync ran.
   */
  refreshMembership?: (groupId: string) => Promise<void>;
  logSecurityEvent?: SecurityEventLogFn;
  /**
   * BUG-08: what this device already shared / requested per group, so app open only does the
   * missing part (GroupSenderKeyService.catchUpMissing). Absent → app open re-shares all.
   */
  shareLog?: SenderKeyShareLog;
  /**
   * Round 2b: a member's message reported the membership head (epoch + hash of the newest signed
   * statement) they verified (GroupSyncService.handlePeerMembershipHead).
   */
  onPeerMembershipHead?: (
    groupId: string,
    senderUserId: string,
    head: { epoch: number; hash: Uint8Array },
  ) => Promise<unknown>;
  /**
   * Round 2b: a group message from `userId` decrypted → re-check their pinned vs current identity
   * key (GroupMikGuard; a new mismatch rotates our key away from them).
   */
  checkMemberIdentity?: (groupId: string, userId: string) => Promise<unknown>;
  /**
   * Round 7 (Option 3): official native Rust libsignal provider & stores for Group Sender Keys.
   */
  libSignal?: {
    provider: SignalCryptoProvider;
    stores: SqlSignalCryptoStores;
  };
};

export type LibSignalDistributionWireV3 = {
  v: 3;
  t: "sender_key_distribution";
  groupId: string;
  senderUserId: string;
  senderDeviceId: string;
  distributionId: string;
  distributionMessageBase64: string;
};

export type ResolveSealedTargetsFn = (
  groupId: string,
) => Promise<{ userId: string; deviceId: string }[]>;

/** Live host view shared by all group-sender-key modules so deps updates take effect immediately. */
export interface GroupSenderKeyHost {
  readonly clock: Clock;
  getDeps(): GroupSenderKeyServiceDeps;
  readonly lastReplyAt: Map<string, number>;
  readonly lastAutoRequestAt: Map<string, number>;
  readonly lastRefreshAt: Map<string, number>;
  readonly headCache: Map<string, { epoch: number; hash: Uint8Array }>;
  getSealedSender(): SealedSenderService | null;
  getResolveSealedTargets(): ResolveSealedTargetsFn | null;
}

/**
 * BUG-08: app open asks a member device for its key again (when we still hold none from it) at
 * most this often. A device that sends us a group message we cannot open is asked right away by
 * the decrypt path, independent of this.
 */
export const SK_CATCHUP_REQUEST_MIN_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Min gap between replies to the same (group, requester device). SEC-06. */
export const SK_REQUEST_REPLY_MIN_INTERVAL_MS = 30_000;

/**
 * Min gap between automatic "send me your key" requests to the same (group, sender device) from the
 * decrypt path. Phase 2 round 0: every held envelope used to send its own request on every pull.
 */
export const SK_AUTO_REQUEST_MIN_INTERVAL_MS = 30_000;

/** Min gap between on-demand membership refreshes for one group. */
export const MEMBERSHIP_REFRESH_MIN_INTERVAL_MS = 30_000;

/** Max chain steps we will walk to prove two distributions are the same key. */
export const MAX_DISTRIBUTION_CHAIN_GAP = 2000;

/** Gate refusals (PeerDirectory) are per-device: skip that device, keep going. */
export function isUnverifiedDevice(e: unknown): boolean {
  if (e instanceof Error && e.name === "UnverifiedDeviceError") return true;
  // Still in the signed list but gone server-side (e.g. logged out): skip it as well.
  const status = (e as { status?: unknown } | null)?.status;
  return e instanceof Error && e.name === "ApiError" && (status === 404 || status === 410);
}

export function parseLibSignalDistributionV3(plaintext: string): LibSignalDistributionWireV3 | null {
  try {
    const j = JSON.parse(plaintext) as Partial<LibSignalDistributionWireV3>;
    if (
      j.v !== 3 ||
      j.t !== "sender_key_distribution" ||
      typeof j.groupId !== "string" ||
      typeof j.senderUserId !== "string" ||
      typeof j.senderDeviceId !== "string" ||
      typeof j.distributionId !== "string" ||
      typeof j.distributionMessageBase64 !== "string"
    ) {
      return null;
    }
    return j as LibSignalDistributionWireV3;
  } catch {
    return null;
  }
}

export function stableKeyIdFromUuid(uuid: string): number {
  let h = 2166136261;
  for (let i = 0; i < uuid.length; i++) {
    h ^= uuid.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) || 1;
}

export function isMissingLibSignalSenderKeyError(e: unknown): boolean {
  const msg = (e instanceof Error ? e.message : String(e)).toLowerCase();
  return (
    msg.includes("no sender key") ||
    msg.includes("missing sender key") ||
    (msg.includes("sender key") && msg.includes("not found")) ||
    msg.includes("invalid key") ||
    msg.includes("session not found") ||
    msg.includes("no session")
  );
}

/**
 * Round 2b: structured (JSON object) group plaintexts carry the sender's verified membership head
 * as `"gm":{"e":<epoch>,"h":"<base64 SHA-256 of the newest statement>"}`, inside the Sender Keys
 * encryption and signature. Older parsers ignore the unknown key; raw-text payloads are unchanged.
 */
export function withMembershipHead(
  plaintext: string,
  head: { epoch: number; hash: Uint8Array } | null,
): string {
  if (!head || head.epoch < 1) return plaintext;
  const trimmed = plaintext.trim();
  if (!trimmed.startsWith("{") || trimmed === "{}") return plaintext;
  try {
    const raw = JSON.parse(trimmed) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || "gm" in (raw as object)) return plaintext;
  } catch {
    return plaintext;
  }
  return `{"gm":${JSON.stringify({ e: head.epoch, h: bytesToBase64(head.hash) })},${trimmed.slice(1)}`;
}

export function readMembershipHead(
  plaintext: string,
): { epoch: number; hash: Uint8Array } | null {
  if (!plaintext.startsWith('{"gm":')) return null;
  try {
    const raw = JSON.parse(plaintext) as { gm?: { e?: unknown; h?: unknown } };
    const e = raw.gm?.e;
    const h = raw.gm?.h;
    if (typeof e !== "number" || !Number.isInteger(e) || e < 1 || typeof h !== "string") return null;
    const hash = base64ToBytes(h);
    return hash.length === 32 ? { epoch: e, hash } : null;
  } catch {
    return null;
  }
}
