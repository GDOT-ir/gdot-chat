import type { SealedSenderService } from "@/lib/session/sealed-sender-service";
import type { GroupsApi } from "@/lib/api/groups-api";
import { SignalCiphertextType, type SignalCryptoProvider } from "@/lib/crypto/signal-crypto-provider";
import type { SqlSignalCryptoStores } from "@/lib/crypto/sql-signal-crypto-stores";
import { shareLogDeviceRef, type SenderKeyShareLog } from "@/lib/session/sender-key-share-log";
import {
  advanceChainKey,
  bytesEqual,
  createSendingSenderKeyState,
  decryptSenderKey,
  encryptSenderKey,
  parseDistributionMessage,
  parseSenderKeyCiphertextMessage,
  serializeDistribution,
  serializeSenderKeyCiphertext,
  stateFromDistribution,
  toDistribution,
  SenderKeyError,
  DEFAULT_MAX_SKIP,
  MAX_HARD_SKIP,
  SENDER_KEY_MESSAGE_TYPE,
  type SenderKeyDistribution,
  type SenderKeyState,
} from "@/lib/crypto/sender-keys";
import {
  base64ToBytes,
  bytesToBase64,
  bytesToText,
  textToBytes,
} from "@/lib/crypto/encoding";
import type { IGroupStore } from "@/lib/db/group-store";
import { membershipHash } from "@/lib/identity/group-membership";
import type { ISenderKeyStore, StoredSenderKey } from "@/lib/db/sender-key-store";
import { zeroize } from "@/lib/identity/bytes";
import type { IMessageStore } from "@/lib/db/message-store";
import type { LocalMessage } from "@/lib/db/types";
import { randomUUID } from "@/lib/crypto/random-id";
import type { Clock } from "@/lib/session/inbound/constants";
import { systemClock } from "@/lib/session/inbound/constants";
import {
  formatGroupSystemMessage,
  parseSenderKeyRequest,
  serializeSenderKeyRequest,
  type GroupSystemEvent,
} from "@/lib/session/group-control-payload";
import {
  serializeGroupControlPayload,
  type GroupControlEvent,
} from "@/lib/protocol/payload";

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
  | "not_reviewed";

export type SecurityEventLogFn = (event: {
  kind: "sender_key_distribution" | "sender_key_request" | "group_ciphertext";
  groupId?: string;
  reason: string;
}) => void;

/** Gate refusals (PeerDirectory) are per-device: skip that device, keep going. */
function isUnverifiedDevice(e: unknown): boolean {
  if (e instanceof Error && e.name === "UnverifiedDeviceError") return true;
  // Still in the signed list but gone server-side (e.g. logged out): skip it as well.
  const status = (e as { status?: unknown } | null)?.status;
  return e instanceof Error && e.name === "ApiError" && (status === 404 || status === 410);
}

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
  /**
   * Re-sync one group's membership from the server (GroupSyncService).
   * Used when a control message names a sender we don't (yet) know as a member,
   * e.g. a distribution that arrives before our own sync ran.
   */
  refreshMembership?: (groupId: string) => Promise<void>;
  logSecurityEvent?: SecurityEventLogFn;
  /**
   * BUG-08: what this device already shared / requested per group, so app open only does the
   * missing part ({@link GroupSenderKeyService.catchUpMissing}). Absent → app open re-shares all.
   */
  shareLog?: SenderKeyShareLog;
  /**
   * Round 2b: a member's message reported the membership head (epoch + hash of the newest signed
   * statement) they verified (GroupSyncService.handlePeerMembershipHead).
   */
  onPeerMembershipHead?: (groupId: string, senderUserId: string, head: { epoch: number; hash: Uint8Array }) => Promise<unknown>;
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

type LibSignalDistributionWireV3 = {
  v: 3;
  t: "sender_key_distribution";
  groupId: string;
  senderUserId: string;
  senderDeviceId: string;
  distributionId: string;
  distributionMessageBase64: string;
};

function parseLibSignalDistributionV3(plaintext: string): LibSignalDistributionWireV3 | null {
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

function stableKeyIdFromUuid(uuid: string): number {
  let h = 2166136261;
  for (let i = 0; i < uuid.length; i++) {
    h ^= uuid.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) || 1;
}

function isMissingLibSignalSenderKeyError(e: unknown): boolean {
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
export function withMembershipHead(plaintext: string, head: { epoch: number; hash: Uint8Array } | null): string {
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

export function readMembershipHead(plaintext: string): { epoch: number; hash: Uint8Array } | null {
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
const MAX_DISTRIBUTION_CHAIN_GAP = 2000;

/**
 * Owns sender-key create/rotate/distribute + group encrypt/decrypt.
 * Distribution uses existing 1:1 Signal sessions via {@link distribute}.
 */
export class GroupSenderKeyService {
  private readonly clock: Clock;
  private deps: GroupSenderKeyServiceDeps;
  private readonly lastReplyAt = new Map<string, number>();
  private readonly lastAutoRequestAt = new Map<string, number>();
  private readonly lastRefreshAt = new Map<string, number>();
  private readonly headCache = new Map<string, { epoch: number; hash: Uint8Array }>();

  constructor(deps: GroupSenderKeyServiceDeps) {
    this.deps = deps;
    this.clock = deps.clock ?? systemClock;
  }

  /** Update local identity after login/device link. */
  setLocalIdentity(userId: string, deviceId: string): void {
    this.deps = { ...this.deps, localUserId: userId, localDeviceId: deviceId };
  }

  /** SEC-04 account switch: forget identity and per-peer throttles held in memory. */
  resetLocalState(): void {
    this.lastReplyAt.clear();
    this.lastAutoRequestAt.clear();
    this.lastRefreshAt.clear();
    this.deps = { ...this.deps, localUserId: "", localDeviceId: "" };
  }

  /** Local user id once identity is set (null before login / start). */
  getLocalUserId(): string | null {
    return this.deps.localUserId && this.deps.localDeviceId ? this.deps.localUserId : null;
  }

  /** Late-bind the membership refresher (GroupSyncService depends on this service). */
  setMembershipRefresher(fn: ((groupId: string) => Promise<void>) | null): void {
    this.deps = { ...this.deps, refreshMembership: fn ?? undefined };
  }

  async ensureOwnSendingKey(groupId: string): Promise<SenderKeyState> {
    const existing = await this.deps.store.getOwn(
      groupId,
      this.deps.localUserId,
      this.deps.localDeviceId,
    );
    if (existing && existing.signingPrivateKey) {
      return {
        keyId: existing.keyId,
        iteration: existing.iteration,
        chainKey: existing.chainKey,
        signingPublicKey: existing.signingPublicKey,
        signingPrivateKey: existing.signingPrivateKey,
      };
    }
    return this.rotateOwnSenderKey(groupId);
  }

  async hasOwnSendingKey(groupId: string): Promise<boolean> {
    const existing = await this.deps.store.getOwn(
      groupId,
      this.deps.localUserId,
      this.deps.localDeviceId,
    );
    return !!existing?.signingPrivateKey;
  }

  private async ensureOwnLibSignalDistributionId(groupId: string, forceRotate = false): Promise<string> {
    const ls = this.deps.libSignal!;
    if (!forceRotate) {
      const existing = await ls.stores.senderKeyBackend.getGroupDistributionId(groupId);
      if (existing) return existing;
    }
    const fresh = randomUUID();
    await ls.stores.senderKeyBackend.setGroupDistributionId(groupId, fresh);
    return fresh;
  }

  private async buildDistributionPlaintext(groupId: string, own: SenderKeyState): Promise<string> {
    const ls = this.deps.libSignal;
    if (ls) {
      const distributionId = await this.ensureOwnLibSignalDistributionId(groupId, false);
      const distBytes = await ls.provider.createSenderKeyDistributionMessage(
        ls.stores,
        { name: this.deps.localDeviceId, deviceId: 1 },
        distributionId,
      );
      const wire: LibSignalDistributionWireV3 = {
        v: 3,
        t: "sender_key_distribution",
        groupId,
        senderUserId: this.deps.localUserId,
        senderDeviceId: this.deps.localDeviceId,
        distributionId,
        distributionMessageBase64: bytesToBase64(distBytes),
      };
      return JSON.stringify(wire);
    }
    return serializeDistribution(
      toDistribution(
        groupId,
        this.deps.localUserId,
        this.deps.localDeviceId,
        own,
      ),
    );
  }

  /** Rotate own key (on member remove/leave) and redistribute to current members. */
  async rotateOwnSenderKey(groupId: string): Promise<SenderKeyState> {
    await this.deps.store.deleteOwn(
      groupId,
      this.deps.localUserId,
      this.deps.localDeviceId,
    );
    if (this.deps.libSignal) {
      const distributionId = await this.ensureOwnLibSignalDistributionId(groupId, true);
      await this.deps.libSignal.provider.createSenderKeyDistributionMessage(
        this.deps.libSignal.stores,
        { name: this.deps.localDeviceId, deviceId: 1 },
        distributionId,
      );
      const state: SenderKeyState = {
        keyId: stableKeyIdFromUuid(distributionId),
        iteration: 0,
        chainKey: new Uint8Array(32),
        signingPublicKey: new Uint8Array(32),
        signingPrivateKey: new Uint8Array(32),
      };
      await this.persistOwn(groupId, state);
      await this.distributeOwnKey(groupId, state);
      return state;
    }
    const state = await createSendingSenderKeyState();
    await this.persistOwn(groupId, state);
    await this.distributeOwnKey(groupId, state);
    return state;
  }

  /**
   * Round-6 decision 2: when an account (a contact or ourselves) loses a device or a device's
   * identity key changes, our sender key in every group we share with it is replaced, so the
   * removed / re-keyed device cannot read what we send next. Returns the groups rotated.
   */
  async rotateForAccountChange(userId: string): Promise<string[]> {
    if (!this.deps.localUserId || !this.deps.localDeviceId) return [];
    const groupIds =
      userId === this.deps.localUserId
        ? (await this.deps.groupStore.listGroups()).map((g) => g.id)
        : await this.deps.groupStore.listActiveGroupIdsForMember(userId);
    const rotated: string[] = [];
    for (const groupId of groupIds) {
      const stillIn = (await this.deps.groupStore.listMembers(groupId, true)).some((m) => m.userId === this.deps.localUserId);
      if (!stillIn || !(await this.hasOwnSendingKey(groupId))) continue;
      try {
        await this.rotateOwnSenderKey(groupId);
        rotated.push(groupId);
      } catch {
        // Next send creates a fresh key if this one failed half way.
      }
    }
    return rotated;
  }

  private async persistOwn(groupId: string, state: SenderKeyState): Promise<void> {
    await this.deps.store.upsert({
      groupId,
      senderUserId: this.deps.localUserId,
      senderDeviceId: this.deps.localDeviceId,
      keyId: state.keyId,
      iteration: state.iteration,
      chainKey: state.chainKey,
      signingPublicKey: state.signingPublicKey,
      signingPrivateKey: state.signingPrivateKey,
      isOwn: true,
      updatedAt: this.clock(),
    });
  }

  async distributeOwnKey(
    groupId: string,
    state?: SenderKeyState,
  ): Promise<void> {
    if (!state && !(await this.hasOwnSendingKey(groupId))) {
      // Creating the key already distributes it — don't send every member a duplicate.
      await this.rotateOwnSenderKey(groupId);
      return;
    }
    const own = state ?? (await this.ensureOwnSendingKey(groupId));
    const dist = await this.buildDistributionPlaintext(groupId, own);
    const members = await this.deps.groupStore.listMembers(groupId, true);
    const posted: string[] = [];
    try {
      for (const m of members) {
        // Strict setting: an unreviewed, unverified newcomer gets nothing (not logged → shared later).
        if (!(await this.mayShareWith(groupId, m.userId))) continue;
        const devices = await this.memberDevicesOrNone(m.userId);
        for (const d of devices) {
          if (
            m.userId === this.deps.localUserId &&
            d.deviceId === this.deps.localDeviceId
          ) {
            continue;
          }
          const ok = await this.distributeUnlessUnverified({
            recipientUserId: m.userId,
            recipientDeviceId: d.deviceId,
            plaintext: dist,
          });
          if (ok) posted.push(shareLogDeviceRef(m.userId, d.deviceId));
        }
      }
    } finally {
      await this.recordShared(groupId, own.keyId, posted);
    }
  }

  private async recordShared(groupId: string, keyId: number, refs: string[]): Promise<void> {
    if (!this.deps.shareLog || refs.length === 0) return;
    await this.deps.shareLog.recordShared(this.deps.localDeviceId, groupId, keyId, refs).catch(() => undefined);
  }

  /**
   * BUG-08 — app open. Only what is missing, never less than needed:
   * - no own sender key yet → create it (creating distributes it to every member device);
   * - own key not yet posted to a current member device (new member, new device, a post that
   *   failed) → post it to that device only;
   * - no key held from a member device → ask it (at most every SK_CATCHUP_REQUEST_MIN_INTERVAL_MS).
   * Group messages and membership are not handled here: messages come from the inbox pull and
   * membership from GroupSyncService.syncAll (both unchanged, every open).
   */
  async catchUpMissing(groupId: string): Promise<{ shared: number; requested: number }> {
    const log = this.deps.shareLog;
    let shared = 0;
    let requested = 0;
    if (!log) {
      // No log (legacy wiring): previous behaviour, share with and ask every member device.
      await this.catchUpForLinkedDevice(groupId);
      return { shared, requested };
    }
    if (!(await this.hasOwnSendingKey(groupId))) {
      // Creating the key distributes it to every member device.
      await this.distributeOwnKey(groupId);
    } else {
      const own = await this.ensureOwnSendingKey(groupId);
      const done = await log.sharedWith(this.deps.localDeviceId, groupId, own.keyId);
      const members = await this.deps.groupStore.listMembers(groupId, true);
      const posted: string[] = [];
      try {
        for (const m of members) {
          if (!(await this.mayShareWith(groupId, m.userId))) continue;
          for (const d of await this.memberDevicesOrNone(m.userId)) {
            if (m.userId === this.deps.localUserId && d.deviceId === this.deps.localDeviceId) continue;
            const ref = shareLogDeviceRef(m.userId, d.deviceId);
            if (done.has(ref)) continue;
            const ok = await this.distributeUnlessUnverified({
              recipientUserId: m.userId,
              recipientDeviceId: d.deviceId,
              plaintext: await this.buildDistributionPlaintext(groupId, own),
            });
            if (ok) {
              posted.push(ref);
              shared++;
            }
          }
        }
      } finally {
        await this.recordShared(groupId, own.keyId, posted);
      }
    }

    const askedAt = await log.requestedAt(this.deps.localDeviceId, groupId);
    const now = this.clock();
    for (const m of await this.deps.groupStore.listMembers(groupId, true)) {
      for (const d of await this.memberDevicesOrNone(m.userId)) {
        if (m.userId === this.deps.localUserId && d.deviceId === this.deps.localDeviceId) continue;
        if (await this.deps.store.get(groupId, m.userId, d.deviceId)) continue;
        const last = askedAt.get(shareLogDeviceRef(m.userId, d.deviceId));
        if (last !== undefined && now - last < SK_CATCHUP_REQUEST_MIN_INTERVAL_MS) continue;
        try {
          await this.requestSenderKeyFrom(groupId, m.userId, d.deviceId);
          requested++;
        } catch (e) {
          if (!isUnverifiedDevice(e)) throw e;
        }
      }
    }
    return { shared, requested };
  }

  /**
   * Step 9: verified devices of a member; a member we must not send to right now (identity
   * changed / no verifiable list) gets nothing instead of aborting the whole fan-out.
   */
  private async memberDevicesOrNone(userId: string): Promise<{ deviceId: string }[]> {
    try {
      return await this.deps.listMemberDevices(userId);
    } catch (e) {
      if (__DEV__) {
        console.warn("[GroupSenderKeys] member devices unavailable", userId, e instanceof Error ? e.message : e);
      }
      return [];
    }
  }

  /** True when posted; false when the gate skipped this device. */
  private async distributeUnlessUnverified(args: Parameters<DistributeFn>[0]): Promise<boolean> {
    try {
      await this.deps.distribute(args);
      return true;
    } catch (e) {
      if (!isUnverifiedDevice(e)) throw e;
      return false;
    }
  }

  /** Share current own key with every device of one (newly added) member. */
  async shareOwnKeyWithUser(groupId: string, userId: string): Promise<void> {
    if (!(await this.mayShareWith(groupId, userId))) return;
    const devices = await this.memberDevicesOrNone(userId);
    for (const d of devices) {
      try {
        await this.shareOwnKeyWithDevice(groupId, userId, d.deviceId);
      } catch (e) {
        if (!isUnverifiedDevice(e)) throw e;
      }
    }
  }

  /**
   * Step 9: devices of `userId` we may send to again (strict-mode acknowledgement, accepted new
   * identity) get our current sender key for every group we share with that user. Only groups
   * where we already have a key: the key ratchets forward, so nothing sent earlier becomes readable.
   */
  async shareOwnKeysWithReleasedDevices(userId: string, deviceIds: string[]): Promise<number> {
    let n = 0;
    for (const groupId of await this.deps.groupStore.listActiveGroupIdsForMember(userId)) {
      if (!(await this.hasOwnSendingKey(groupId))) continue;
      for (const deviceId of deviceIds) {
        try {
          // Only devices that actually got the key count (strict / quarantine / key-check gates skip).
          if (await this.shareOwnKeyWithDevice(groupId, userId, deviceId)) n++;
        } catch (e) {
          if (!isUnverifiedDevice(e)) throw e;
        }
      }
    }
    return n;
  }

  /**
   * Phase 3 round 2: false when `userId` must not get our sender key in this group (quarantined,
   * or an unreviewed unverified newcomer while "Don't send to groups with unverified new members"
   * is on). Our own other devices always may.
   */
  private async mayShareWith(groupId: string, userId: string): Promise<boolean> {
    if (userId === this.deps.localUserId || !this.deps.shouldShareWith) return true;
    return this.deps.shouldShareWith(groupId, userId);
  }

  /** Share current own key to one device (catch-up / request response). True when it was sent. */
  async shareOwnKeyWithDevice(
    groupId: string,
    recipientUserId: string,
    recipientDeviceId: string,
  ): Promise<boolean> {
    if (
      recipientUserId === this.deps.localUserId &&
      recipientDeviceId === this.deps.localDeviceId
    ) {
      return false;
    }
    if (!(await this.mayShareWith(groupId, recipientUserId))) return false;
    const own = await this.ensureOwnSendingKey(groupId);
    const dist = await this.buildDistributionPlaintext(groupId, own);
    await this.deps.distribute({
      recipientUserId,
      recipientDeviceId,
      plaintext: dist,
    });
    await this.recordShared(groupId, own.keyId, [shareLogDeviceRef(recipientUserId, recipientDeviceId)]);
    return true;
  }

  /** This phone's verified membership head for the group (newest stored signed statement). */
  async membershipHead(groupId: string): Promise<{ epoch: number; hash: Uint8Array } | null> {
    const g = await this.deps.groupStore.getGroup(groupId);
    const epoch = g?.membershipEpoch ?? 0;
    if (!g?.membershipConfirmed || epoch < 1 || !this.deps.groupStore.listMembershipOps) return null;
    const cached = this.headCache.get(groupId);
    if (cached?.epoch === epoch) return cached;
    const last = (await this.deps.groupStore.listMembershipOps(groupId)).find((o) => o.epoch === epoch);
    if (!last) return null;
    const head = { epoch, hash: membershipHash(last.body) };
    this.headCache.set(groupId, head);
    return head;
  }

  /** Decrypt-path request: at most one per (group, sender device) every SK_AUTO_REQUEST_MIN_INTERVAL_MS. */
  private autoRequestSenderKey(groupId: string, senderUserId: string, senderDeviceId: string): void {
    const key = `${groupId}|${senderUserId}|${senderDeviceId}`;
    const now = this.clock();
    const last = this.lastAutoRequestAt.get(key);
    if (last !== undefined && now - last < SK_AUTO_REQUEST_MIN_INTERVAL_MS) return;
    this.lastAutoRequestAt.set(key, now);
    void this.requestSenderKeyFrom(groupId, senderUserId, senderDeviceId).catch(() => undefined);
  }

  async requestSenderKeyFrom(
    groupId: string,
    senderUserId: string,
    senderDeviceId: string,
  ): Promise<void> {
    const plaintext = serializeSenderKeyRequest({
      groupId,
      requesterUserId: this.deps.localUserId,
      requesterDeviceId: this.deps.localDeviceId,
    });
    await this.deps.distribute({
      recipientUserId: senderUserId,
      recipientDeviceId: senderDeviceId,
      plaintext,
    });
    await this.deps.shareLog
      ?.recordRequested(this.deps.localDeviceId, groupId, [shareLogDeviceRef(senderUserId, senderDeviceId)], this.clock())
      .catch(() => undefined);
  }

  /**
   * Handle a decrypted control plaintext (SKD or SK request).
   * Returns true if consumed — consumed messages are never shown as chat text,
   * even when rejected.
   */
  async ingestControlPlaintext(
    plaintext: string,
    ctx?: ControlPlaintextContext,
  ): Promise<boolean> {
    return (await this.ingestControlPlaintextDetailed(plaintext, ctx)).consumed;
  }

  async ingestControlPlaintextDetailed(
    plaintext: string,
    ctx?: ControlPlaintextContext,
  ): Promise<ControlIngestOutcome> {
    const v3Dist = parseLibSignalDistributionV3(plaintext);
    if (v3Dist) {
      const outcome = await this.ingestLibSignalDistributionV3(v3Dist, ctx);
      if (!outcome.accepted) {
        this.deps.logSecurityEvent?.({
          kind: "sender_key_distribution",
          groupId: v3Dist.groupId,
          reason: outcome.reason ?? "rejected",
        });
      }
      return { consumed: true, kind: "distribution", ...outcome };
    }
    const parsedDist = parseDistributionMessage(plaintext);
    if (parsedDist) {
      const outcome = await this.ingestDistributionParsed(parsedDist, ctx);
      if (!outcome.accepted) {
        this.deps.logSecurityEvent?.({
          kind: "sender_key_distribution",
          groupId:
            parsedDist.kind === "v2" ? parsedDist.distribution.groupId : undefined,
          reason: outcome.reason ?? "rejected",
        });
      }
      return { consumed: true, kind: "distribution", ...outcome };
    }
    const req = parseSenderKeyRequest(plaintext);
    if (!req) return { consumed: false };
    const outcome = await this.handleSenderKeyRequest(req, ctx);
    if (!outcome.replied && outcome.reason) {
      this.deps.logSecurityEvent?.({
        kind: "sender_key_request",
        groupId: req.groupId,
        reason: outcome.reason,
      });
    }
    return { consumed: true, kind: "request", ...outcome };
  }

  /**
   * SEC-06: reply only to the authenticated 1:1 sender, only if it is the
   * requester named in the payload, and only if it is an active member.
   */
  private async handleSenderKeyRequest(
    req: { groupId: string; requesterUserId: string; requesterDeviceId: string },
    ctx?: ControlPlaintextContext,
  ): Promise<{ replied: boolean; reason?: SenderKeyRejectReason }> {
    if (!ctx) return { replied: false, reason: "no_context" };
    if (ctx.channel !== "direct") return { replied: false, reason: "wrong_channel" };
    if (
      req.requesterUserId !== ctx.senderUserId ||
      req.requesterDeviceId !== ctx.senderDeviceId
    ) {
      return { replied: false, reason: "sender_mismatch" };
    }
    if (
      req.requesterUserId === this.deps.localUserId &&
      req.requesterDeviceId === this.deps.localDeviceId
    ) {
      return { replied: false, reason: "own_key" };
    }
    if (!(await this.isActiveMember(req.groupId, this.deps.localUserId, true))) {
      return { replied: false, reason: "self_not_member" };
    }
    if (!(await this.isActiveMember(req.groupId, req.requesterUserId, true))) {
      return { replied: false, reason: "sender_not_member" };
    }
    if (!(await this.mayShareWith(req.groupId, req.requesterUserId))) {
      return { replied: false, reason: "not_reviewed" };
    }
    const rlKey = `${req.groupId}|${req.requesterUserId}|${req.requesterDeviceId}`;
    const now = this.clock();
    const last = this.lastReplyAt.get(rlKey);
    if (last !== undefined && now - last < SK_REQUEST_REPLY_MIN_INTERVAL_MS) {
      return { replied: false, reason: "rate_limited" };
    }
    this.lastReplyAt.set(rlKey, now);
    await this.shareOwnKeyWithDevice(
      req.groupId,
      req.requesterUserId,
      req.requesterDeviceId,
    );
    return { replied: true };
  }

  /** @deprecated use ingestControlPlaintext with an authenticated context. */
  async ingestDistribution(
    plaintext: string,
    ctx?: ControlPlaintextContext,
  ): Promise<boolean> {
    const parsed = parseDistributionMessage(plaintext);
    if (!parsed) return false;
    await this.ingestDistributionParsed(parsed, ctx);
    return true;
  }

  /**
   * SEC-01: accept an SKD only over a 1:1 Signal session, only from the device
   * that owns the key, only from an active member, and never let it replace
   * different key material already stored for (sender, keyId).
   */
  private async ingestLibSignalDistributionV3(
    d: LibSignalDistributionWireV3,
    ctx?: ControlPlaintextContext,
  ): Promise<{ accepted: boolean; reason?: SenderKeyRejectReason }> {
    if (!this.deps.libSignal) return { accepted: false, reason: "unsupported_version" };
    if (!ctx) return { accepted: false, reason: "no_context" };
    if (ctx.channel !== "direct") return { accepted: false, reason: "wrong_channel" };
    if (d.senderUserId !== ctx.senderUserId || d.senderDeviceId !== ctx.senderDeviceId) {
      return { accepted: false, reason: "sender_mismatch" };
    }
    if (d.senderUserId === this.deps.localUserId && d.senderDeviceId === this.deps.localDeviceId) {
      return { accepted: false, reason: "own_key" };
    }
    if (!(await this.isActiveMember(d.groupId, d.senderUserId, true))) {
      return { accepted: false, reason: "sender_not_member" };
    }
    if (!(await this.isActiveMember(d.groupId, this.deps.localUserId, false))) {
      return { accepted: false, reason: "self_not_member" };
    }
    const distBytes = base64ToBytes(d.distributionMessageBase64);
    await this.deps.libSignal.provider.processSenderKeyDistributionMessage(
      this.deps.libSignal.stores,
      { name: d.senderDeviceId, deviceId: 1 },
      distBytes,
    );
    await this.deps.store.upsert({
      groupId: d.groupId,
      senderUserId: d.senderUserId,
      senderDeviceId: d.senderDeviceId,
      keyId: stableKeyIdFromUuid(d.distributionId),
      iteration: 0,
      chainKey: new Uint8Array(32),
      signingPublicKey: new Uint8Array(32),
      signingPrivateKey: null,
      isOwn: false,
      updatedAt: this.clock(),
    });
    return { accepted: true };
  }

  private async ingestDistributionParsed(
    parsed: NonNullable<ReturnType<typeof parseDistributionMessage>>,
    ctx?: ControlPlaintextContext,
  ): Promise<{ accepted: boolean; reason?: SenderKeyRejectReason }> {
    if (parsed.kind !== "v2") return { accepted: false, reason: "unsupported_version" };
    const d = parsed.distribution;
    if (!ctx) return { accepted: false, reason: "no_context" };
    if (ctx.channel !== "direct") return { accepted: false, reason: "wrong_channel" };
    if (
      d.senderUserId !== ctx.senderUserId ||
      d.senderDeviceId !== ctx.senderDeviceId
    ) {
      return { accepted: false, reason: "sender_mismatch" };
    }
    if (
      d.senderUserId === this.deps.localUserId &&
      d.senderDeviceId === this.deps.localDeviceId
    ) {
      return { accepted: false, reason: "own_key" };
    }
    if (!(await this.isActiveMember(d.groupId, d.senderUserId, true))) {
      return { accepted: false, reason: "sender_not_member" };
    }
    if (!(await this.isActiveMember(d.groupId, this.deps.localUserId, false))) {
      return { accepted: false, reason: "self_not_member" };
    }

    const existing = await this.deps.store.get(
      d.groupId,
      d.senderUserId,
      d.senderDeviceId,
      d.keyId,
    );
    if (existing) {
      if (this.isSameKey(existing, d)) {
        // Re-share of a key we already hold: keep ours (never rewind) — unless we
        // fell more than DEFAULT_MAX_SKIP behind it (SEC-19), see below.
        await this.adoptForwardDistributionIfTooFarBehind(existing, d);
        return { accepted: true };
      }
      // SEC-19: same signing key and the distribution is more than
      // MAX_DISTRIBUTION_CHAIN_GAP ahead, so the chain walk cannot prove it, but
      // the sender has moved far past us. Treat like the verified case below.
      if (
        !existing.isOwn &&
        bytesEqual(existing.signingPublicKey, d.signingPublicKey) &&
        d.iteration - existing.iteration > MAX_DISTRIBUTION_CHAIN_GAP &&
        (await this.adoptForwardDistributionIfTooFarBehind(existing, d))
      ) {
        return { accepted: true };
      }
      return { accepted: false, reason: "conflicting_key" };
    }

    const state = stateFromDistribution(d);
    await this.deps.store.upsert({
      groupId: d.groupId,
      senderUserId: d.senderUserId,
      senderDeviceId: d.senderDeviceId,
      keyId: state.keyId,
      iteration: state.iteration,
      chainKey: state.chainKey,
      signingPublicKey: state.signingPublicKey,
      signingPrivateKey: null,
      isOwn: false,
      updatedAt: this.clock(),
    });
    return { accepted: true };
  }

  /** Same signing key and the chains are the same ratchet at different points. */
  private isSameKey(existing: StoredSenderKey, d: SenderKeyDistribution): boolean {
    if (!bytesEqual(existing.signingPublicKey, d.signingPublicKey)) return false;
    const gap = d.iteration - existing.iteration;
    if (Math.abs(gap) > MAX_DISTRIBUTION_CHAIN_GAP) return false;
    // Distribution consistency may legitimately walk up to
    // MAX_DISTRIBUTION_CHAIN_GAP (2000) steps, above the 500 default (SEC-19).
    let advanced: Uint8Array | null = null;
    try {
      if (gap >= 0) {
        advanced = advanceChainKey(existing.chainKey, gap, MAX_HARD_SKIP);
        return bytesEqual(advanced, d.chainKey);
      }
      advanced = advanceChainKey(d.chainKey, -gap, MAX_HARD_SKIP);
      return bytesEqual(advanced, existing.chainKey);
    } catch {
      return false;
    } finally {
      zeroize(advanced);
    }
  }

  /**
   * SEC-19: Sender Keys ratchet forward only, so a sender's fresh distribution
   * carries its CURRENT chain position. If we are more than DEFAULT_MAX_SKIP
   * messages behind that position, every new message from this sender fails with
   * TOO_OLD. The distribution arrived over the sender's authenticated 1:1 Signal
   * session and was proven (or, beyond the walk bound, matched by signing key +
   * keyId and strictly newer) to be the same sender key, so move our stored
   * receiving state forward to it. Never rewinds; never touches our own keys.
   * Messages between our old position and the new one can no longer be opened
   * (they were already beyond the skip bound).
   */
  private async adoptForwardDistributionIfTooFarBehind(
    existing: StoredSenderKey,
    d: SenderKeyDistribution,
  ): Promise<boolean> {
    if (existing.isOwn) return false;
    if (d.iteration - existing.iteration <= DEFAULT_MAX_SKIP) return false;
    await this.deps.store.upsert({
      ...existing,
      iteration: d.iteration,
      chainKey: new Uint8Array(d.chainKey),
      signingPrivateKey: null,
      updatedAt: this.clock(),
    });
    return true;
  }

  private async isActiveMember(
    groupId: string,
    userId: string,
    allowRefresh: boolean,
  ): Promise<boolean> {
    const check = async () =>
      (await this.deps.groupStore.listMembers(groupId, true)).some(
        (m) => m.userId === userId,
      );
    if (await check()) return true;
    if (!allowRefresh || !this.deps.refreshMembership) return false;
    const now = this.clock();
    const last = this.lastRefreshAt.get(groupId);
    if (last !== undefined && now - last < MEMBERSHIP_REFRESH_MIN_INTERVAL_MS) {
      return false;
    }
    this.lastRefreshAt.set(groupId, now);
    try {
      await this.deps.refreshMembership(groupId);
    } catch {
      return false;
    }
    return check();
  }

  /**
   * Encrypt arbitrary plaintext + fan-out via Groups API (Sender Keys).
   */
  private sealedSender: SealedSenderService | null = null;
  private resolveSealedTargets: ((groupId: string) => Promise<{ userId: string; deviceId: string }[]>) | null = null;

  setSealedSender(
    svc: SealedSenderService | null,
    resolveTargets: ((groupId: string) => Promise<{ userId: string; deviceId: string }[]>) | null,
  ): void {
    this.sealedSender = svc;
    this.resolveSealedTargets = resolveTargets;
  }

  async encryptAndSendGroupPlaintext(
    groupId: string,
    plaintext: string,
  ): Promise<{ envelopeIds: string[] }> {
    const blocked = await this.deps.assertCanSend?.(groupId);
    if (blocked) throw new Error(blocked);
    await this.ensureOwnSendingKey(groupId);
    const head = await this.membershipHead(groupId).catch(() => null);
    const payloadBytes = textToBytes(withMembershipHead(plaintext, head));

    let ctBase64: string;
    let sealedInnerType: number = SENDER_KEY_MESSAGE_TYPE;
    if (this.deps.libSignal) {
      const distributionId = await this.ensureOwnLibSignalDistributionId(groupId, false);
      const ct = await this.deps.libSignal.provider.groupEncrypt(
        this.deps.libSignal.stores,
        { name: this.deps.localDeviceId, deviceId: 1 },
        distributionId,
        payloadBytes,
      );
      ctBase64 = bytesToBase64(ct.body);
      sealedInnerType = SignalCiphertextType.SENDERKEY;
    } else {
      const state = await this.ensureOwnSendingKey(groupId);
      const { wire, nextState } = await encryptSenderKey(state, payloadBytes);
      await this.persistOwn(groupId, nextState);
      const wireJson = serializeSenderKeyCiphertext(wire);
      ctBase64 = bytesToBase64(textToBytes(wireJson));
    }

    if (this.sealedSender?.isConfigured() && this.resolveSealedTargets) {
      const targets = await this.resolveSealedTargets(groupId).catch(() => []);
      if (targets.length > 0) {
        const sealedRes = await this.sealedSender.trySendSealedGroupMessage({
          groupId,
          targets,
          messageType: sealedInnerType,
          ciphertextBase64: ctBase64,
        });
        if (sealedRes) return { envelopeIds: [] };
      }
    }
    const result = await this.deps.groupsApi.send(groupId, {
      messageType: SENDER_KEY_MESSAGE_TYPE,
      ciphertextBase64: ctBase64,
    });
    return { envelopeIds: result.envelopeIds };
  }

  /** Run membership-head and MIK hooks for a group plaintext already decrypted via libsignal Sealed Sender. */
  notifyDecryptedGroupPlaintext(groupId: string, senderUserId: string, text: string): void {
    const head = this.deps.onPeerMembershipHead ? readMembershipHead(text) : null;
    if (head) {
      void Promise.resolve()
        .then(() => this.deps.onPeerMembershipHead!(groupId, senderUserId, head))
        .catch(() => undefined);
    }
    if (this.deps.checkMemberIdentity && senderUserId !== this.deps.localUserId) {
      void Promise.resolve()
        .then(() => this.deps.checkMemberIdentity!(groupId, senderUserId))
        .catch(() => undefined);
    }
  }

  async encryptAndSendGroupText(
    groupId: string,
    text: string,
  ): Promise<{ envelopeIds: string[] }> {
    // Raw text for backwards-compatible decrypt helpers; structured
    // payloads (media/reaction/control) use encryptAndSendGroupPlaintext.
    return this.encryptAndSendGroupPlaintext(groupId, text);
  }

  /** Actor-authenticated membership/control event (E2EE via Sender Keys). */
  async sendGroupControl(
    groupId: string,
    event: GroupControlEvent,
    opts?: { subjectUserId?: string; name?: string },
  ): Promise<{ envelopeIds: string[] }> {
    return this.encryptAndSendGroupPlaintext(
      groupId,
      serializeGroupControlPayload({
        event,
        actorUserId: this.deps.localUserId,
        subjectUserId: opts?.subjectUserId,
        name: opts?.name,
      }),
    );
  }

  /**
   * Decrypt group envelope ciphertext (base64 of UTF-8 JSON wire).
   * `missing_key` → leave on server and request distribution.
   * `failed` → permanent (legacy v1, unsigned, bad signature, corrupt).
   */
  async tryDecryptGroupCiphertext(args: {
    groupId: string;
    senderUserId: string;
    senderDeviceId: string;
    ciphertextBase64: string;
  }): Promise<{ text: string } | "missing_key" | "failed"> {
    if (this.deps.libSignal) {
      let ctBytes: Uint8Array;
      try {
        ctBytes = base64ToBytes(args.ciphertextBase64);
      } catch {
        return "failed";
      }
      if (ctBytes.length > 0 && ctBytes[0] === 0x7b) {
        return "failed";
      }
      try {
        const pt = await this.deps.libSignal.provider.groupDecrypt(
          this.deps.libSignal.stores,
          { name: args.senderDeviceId, deviceId: 1 },
          ctBytes,
        );
        const text = bytesToText(pt);
        this.notifyDecryptedGroupPlaintext(args.groupId, args.senderUserId, text);
        return { text };
      } catch (e) {
        if (isMissingLibSignalSenderKeyError(e)) {
          this.autoRequestSenderKey(args.groupId, args.senderUserId, args.senderDeviceId);
          return "missing_key";
        }
        return "failed";
      }
    }
    let wireJson: string;
    try {
      wireJson = bytesToText(base64ToBytes(args.ciphertextBase64));
    } catch {
      return "failed";
    }
    const parsed = parseSenderKeyCiphertextMessage(wireJson);
    if (!parsed) return "failed";
    if (parsed.kind !== "v2") {
      this.deps.logSecurityEvent?.({
        kind: "group_ciphertext",
        groupId: args.groupId,
        reason: "unsupported_version",
      });
      return "failed";
    }
    const wire = parsed.wire;

    const stored = await this.deps.store.get(
      args.groupId,
      args.senderUserId,
      args.senderDeviceId,
      wire.keyId,
    );
    if (!stored) {
      // Best-effort request (throttled); caller leaves envelope on server for retry.
      this.autoRequestSenderKey(args.groupId, args.senderUserId, args.senderDeviceId);
      return "missing_key";
    }

    try {
      const { plaintext, nextState } = await decryptSenderKey(
        {
          keyId: stored.keyId,
          iteration: stored.iteration,
          chainKey: stored.chainKey,
          signingPublicKey: stored.signingPublicKey,
          signingPrivateKey: null,
        },
        wire,
      );
      await this.deps.store.upsert({
        ...stored,
        iteration: nextState.iteration,
        chainKey: nextState.chainKey,
        updatedAt: this.clock(),
      });
      const text = bytesToText(plaintext);
      const head = this.deps.onPeerMembershipHead ? readMembershipHead(text) : null;
      if (head) {
        // Off the decrypt path: a refetch may take a while and must not block this envelope.
        void Promise.resolve()
          .then(() => this.deps.onPeerMembershipHead!(args.groupId, args.senderUserId, head))
          .catch(() => undefined);
      }
      if (this.deps.checkMemberIdentity && args.senderUserId !== this.deps.localUserId) {
        void Promise.resolve()
          .then(() => this.deps.checkMemberIdentity!(args.groupId, args.senderUserId))
          .catch(() => undefined);
      }
      return { text };
    } catch (e) {
      if (e instanceof SenderKeyError && e.code === "UNKNOWN_KEY_ID") {
        this.autoRequestSenderKey(args.groupId, args.senderUserId, args.senderDeviceId);
        return "missing_key";
      }
      if (e instanceof SenderKeyError && e.code === "TOO_OLD") {
        // SEC-19: we are > DEFAULT_MAX_SKIP messages behind this sender key.
        // The signature was already verified, so this is the real sender. Ask
        // (throttled) for its fresh distribution, which moves our state forward
        // (see adoptForwardDistributionIfTooFarBehind), and hold the envelope on
        // the server instead of dropping it as a permanent failure.
        this.autoRequestSenderKey(args.groupId, args.senderUserId, args.senderDeviceId);
        return "missing_key";
      }
      if (e instanceof SenderKeyError && e.code === "BAD_SIGNATURE") {
        this.deps.logSecurityEvent?.({
          kind: "group_ciphertext",
          groupId: args.groupId,
          reason: "bad_signature",
        });
      }
      return "failed";
    }
  }

  /**
   * Legacy SignalR GroupMembershipChanged handling (used only when the
   * server-truth GroupSyncService cannot reach the API).
   * Remaining members rotate; new members get our key; we request catch-up if added.
   */
  async handleMembershipChanged(payload: {
    groupId: string;
    change: string;
    actorUserId: string;
    subjectUserId?: string | null;
    at?: string | number;
  }): Promise<void> {
    const groupId = payload.groupId;
    const change = payload.change as GroupSystemEvent;
    const at =
      typeof payload.at === "number"
        ? payload.at
        : payload.at
          ? Date.parse(payload.at) || this.clock()
          : this.clock();

    if (change === "removed" || change === "left") {
      const subject = payload.subjectUserId ?? null;
      if (subject) {
        await this.deps.groupStore.markMemberLeft(groupId, subject, at);
      }
      // Remaining active members (including us if still in) rotate.
      const stillIn = (await this.deps.groupStore.listMembers(groupId, true)).some(
        (m) => m.userId === this.deps.localUserId,
      );
      if (stillIn) {
        await this.rotateOwnSenderKey(groupId);
      }
    } else if (change === "added") {
      const subject = payload.subjectUserId;
      if (subject) {
        const username =
          (await this.deps.resolveUsername?.(subject)) ?? subject.slice(0, 8);
        await this.deps.groupStore.upsertMember({
          groupId,
          userId: subject,
          username,
          role: "member",
          joinedAt: at,
          leftAt: null,
        });
      }
      const stillIn = (await this.deps.groupStore.listMembers(groupId, true)).some(
        (m) => m.userId === this.deps.localUserId,
      );
      if (stillIn) {
        // Share our current key with the new member's devices.
        if (subject && subject !== this.deps.localUserId) {
          await this.shareOwnKeyWithUser(groupId, subject);
        }
        // If we were the one added (or new linked device joining), request keys.
        if (subject === this.deps.localUserId) {
          await this.requestCatchUp(groupId);
        }
      }
    }

    // System messages are E2EE group_control payloads from the actor, not SignalR plaintext.
  }

  /** New linked device: ensure own key exists and request others' keys. */
  async catchUpForLinkedDevice(groupId: string): Promise<void> {
    await this.distributeOwnKey(groupId);
    await this.requestCatchUp(groupId);
  }

  /** Ask every other active member device for its current sender key. */
  async requestCatchUp(groupId: string): Promise<void> {
    const members = await this.deps.groupStore.listMembers(groupId, true);
    for (const m of members) {
      const devices = await this.memberDevicesOrNone(m.userId);
      for (const d of devices) {
        if (m.userId === this.deps.localUserId && d.deviceId === this.deps.localDeviceId) {
          continue;
        }
        try {
          await this.requestSenderKeyFrom(groupId, m.userId, d.deviceId);
        } catch (e) {
          if (!isUnverifiedDevice(e)) throw e;
        }
      }
    }
  }

  /**
   * Apply a verified group_control event as a local system row.
   * Caller must authenticate the actor (admin / self-leave).
   */
  async applyVerifiedGroupControl(args: {
    groupId: string;
    event: GroupControlEvent;
    actorUserId: string;
    subjectUserId?: string | null;
    name?: string | null;
    serverEnvelopeId?: string;
  }): Promise<void> {
    if (!this.deps.messageStore) return;
    if (args.event === "renamed") {
      const actor =
        (await this.deps.resolveUsername?.(args.actorUserId)) ??
        args.actorUserId.slice(0, 8);
      const text = args.name
        ? `${actor} renamed the group to "${args.name}"`
        : `${actor} renamed the group`;
      await this.insertSystemRow(args.groupId, text, args.serverEnvelopeId);
      return;
    }
    const change = args.event as GroupSystemEvent;
    const actor =
      (await this.deps.resolveUsername?.(args.actorUserId)) ??
      args.actorUserId.slice(0, 8);
    const subject = args.subjectUserId
      ? ((await this.deps.resolveUsername?.(args.subjectUserId)) ??
        args.subjectUserId.slice(0, 8))
      : null;
    const text = formatGroupSystemMessage(change, actor, subject);
    await this.insertSystemRow(args.groupId, text, args.serverEnvelopeId);
  }

  async insertSystemNotice(groupId: string, text: string, dedupeKey: string): Promise<void> {
    if (!this.deps.messageStore) return;
    const existing = await this.deps.messageStore.getByClientId(dedupeKey);
    if (existing) return;
    await this.insertSystemRow(groupId, text, undefined, dedupeKey);
  }

  private async insertSystemRow(
    groupId: string,
    text: string,
    serverEnvelopeId?: string,
    clientId?: string,
  ): Promise<void> {
    if (!this.deps.messageStore) return;
    if (serverEnvelopeId) {
      const existing = await this.deps.messageStore.getByServerEnvelopeId(
        serverEnvelopeId,
      );
      if (existing) return;
    }
    const now = this.clock();
    const row: LocalMessage = {
      id: randomUUID(),
      clientId: clientId ?? randomUUID(),
      conversationId: groupId,
      direction: "incoming",
      kind: "text",
      plaintext: text,
      status: "sent",
      senderDeviceId: "system",
      serverEnvelopeId,
      createdAt: now,
    };
    await this.deps.messageStore.insert(row);
    await this.deps.groupStore.touchPreview(groupId, text, now);
  }
}
