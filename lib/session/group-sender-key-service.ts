import type { SenderKeyState } from "@/lib/crypto/sender-keys";
import type { GroupControlEvent } from "@/lib/protocol/payload";
import type { Clock } from "@/lib/session/inbound/constants";
import { systemClock } from "@/lib/session/inbound/constants";
import type { SealedSenderService } from "@/lib/session/sealed-sender-service";
import {
  rotateGroupDeliveryKeyOnRemoval,
  type DeliveryKeyRotationOutcome,
  type RotateDeliveryKeyOptions,
} from "./group-sender-keys/delivery-key-rotation";
import {
  broadcastOwnMemberProfile,
  broadcastOwnPeerDeliveryKey,
  setGroupTitle,
} from "./group-sender-keys/state-sync";
import {
  ingestControlPlaintext,
  ingestControlPlaintextDetailed,
  ingestDistribution,
} from "./group-sender-keys/ingest";
import {
  applyVerifiedGroupControl,
  handleMembershipChanged,
  insertSystemNotice,
} from "./group-sender-keys/membership-and-notices";
import {
  encryptAndSendGroupPlaintext,
  encryptAndSendGroupText,
  notifyDecryptedGroupPlaintext,
  sendGroupControl,
  tryDecryptGroupCiphertext,
} from "./group-sender-keys/messaging";
import {
  ensureOwnSendingKey,
  hasOwnSendingKey,
  membershipHead,
  rotateForAccountChange,
  rotateOwnSenderKey,
} from "./group-sender-keys/own-keys";
import {
  catchUpForLinkedDevice,
  catchUpMissing,
  distributeOwnKey,
  requestCatchUp,
  requestSenderKeyFrom,
  shareOwnKeysWithReleasedDevices,
  shareOwnKeyWithDevice,
  shareOwnKeyWithUser,
} from "./group-sender-keys/sharing";
import {
  MEMBERSHIP_REFRESH_MIN_INTERVAL_MS,
  readMembershipHead,
  SK_AUTO_REQUEST_MIN_INTERVAL_MS,
  SK_CATCHUP_REQUEST_MIN_INTERVAL_MS,
  SK_REQUEST_REPLY_MIN_INTERVAL_MS,
  withMembershipHead,
  type ControlChannel,
  type ControlIngestOutcome,
  type ControlPlaintextContext,
  type DistributeFn,
  type GroupSenderKeyHost,
  type GroupSenderKeyServiceDeps,
  type ListMemberDevicesFn,
  type ResolveSealedTargetsFn,
  type SecurityEventLogFn,
  type SenderKeyRejectReason,
} from "./group-sender-keys/types";

export {
  MEMBERSHIP_REFRESH_MIN_INTERVAL_MS,
  readMembershipHead,
  SK_AUTO_REQUEST_MIN_INTERVAL_MS,
  SK_CATCHUP_REQUEST_MIN_INTERVAL_MS,
  SK_REQUEST_REPLY_MIN_INTERVAL_MS,
  withMembershipHead,
};
export type {
  ControlChannel,
  ControlIngestOutcome,
  ControlPlaintextContext,
  DistributeFn,
  GroupSenderKeyServiceDeps,
  ListMemberDevicesFn,
  SecurityEventLogFn,
  SenderKeyRejectReason,
};

/**
 * Owns sender-key create/rotate/distribute + group encrypt/decrypt.
 * Distribution uses existing 1:1 Signal sessions via `distribute`.
 */
export class GroupSenderKeyService {
  private readonly clock: Clock;
  private deps: GroupSenderKeyServiceDeps;
  private readonly lastReplyAt = new Map<string, number>();
  private readonly lastAutoRequestAt = new Map<string, number>();
  private readonly lastRefreshAt = new Map<string, number>();
  private readonly headCache = new Map<string, { epoch: number; hash: Uint8Array }>();
  private sealedSender: SealedSenderService | null = null;
  private resolveSealedTargets: ResolveSealedTargetsFn | null = null;
  private readonly host: GroupSenderKeyHost;
  private readonly boundDistribute = (groupId: string, state?: SenderKeyState) =>
    distributeOwnKey(this.host, groupId, state);

  constructor(deps: GroupSenderKeyServiceDeps) {
    this.deps = deps;
    this.clock = deps.clock ?? systemClock;
    this.host = {
      clock: this.clock,
      getDeps: () => this.deps,
      lastReplyAt: this.lastReplyAt,
      lastAutoRequestAt: this.lastAutoRequestAt,
      lastRefreshAt: this.lastRefreshAt,
      headCache: this.headCache,
      getSealedSender: () => this.sealedSender,
      getResolveSealedTargets: () => this.resolveSealedTargets,
    };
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
    return ensureOwnSendingKey(this.host, groupId, this.boundDistribute);
  }

  async hasOwnSendingKey(groupId: string): Promise<boolean> {
    return hasOwnSendingKey(this.host, groupId);
  }

  /** Rotate own key (on member remove/leave) and redistribute to current members. */
  async rotateOwnSenderKey(groupId: string): Promise<SenderKeyState> {
    return rotateOwnSenderKey(this.host, groupId, this.boundDistribute);
  }

  /**
   * Round-6 decision 2: when an account (a contact or ourselves) loses a device or a device's
   * identity key changes, our sender key in every group we share with it is replaced, so the
   * removed / re-keyed device cannot read what we send next. Returns the groups rotated.
   */
  async rotateForAccountChange(userId: string): Promise<string[]> {
    return rotateForAccountChange(this.host, userId, this.boundDistribute);
  }

  async distributeOwnKey(
    groupId: string,
    state?: SenderKeyState,
  ): Promise<void> {
    return distributeOwnKey(this.host, groupId, state);
  }

  /**
   * BUG-08 — app open. Only what is missing, never less than needed.
   */
  async catchUpMissing(groupId: string): Promise<{ shared: number; requested: number }> {
    return catchUpMissing(this.host, groupId);
  }

  /** Share current own key with every device of one (newly added) member. */
  async shareOwnKeyWithUser(groupId: string, userId: string): Promise<void> {
    return shareOwnKeyWithUser(this.host, groupId, userId);
  }

  /**
   * Step 9: devices of `userId` we may send to again get our current sender key for every group
   * we share with that user where we already have a key.
   */
  async shareOwnKeysWithReleasedDevices(userId: string, deviceIds: string[]): Promise<number> {
    return shareOwnKeysWithReleasedDevices(this.host, userId, deviceIds);
  }

  /** Share current own key to one device (catch-up / request response). True when it was sent. */
  async shareOwnKeyWithDevice(
    groupId: string,
    recipientUserId: string,
    recipientDeviceId: string,
  ): Promise<boolean> {
    return shareOwnKeyWithDevice(this.host, groupId, recipientUserId, recipientDeviceId);
  }

  /** This phone's verified membership head for the group (newest stored signed statement). */
  async membershipHead(groupId: string): Promise<{ epoch: number; hash: Uint8Array } | null> {
    return membershipHead(this.host, groupId);
  }

  /** SEC-89: clear old group delivery access key locally and rotate if elected active admin. */
  async rotateGroupDeliveryKeyOnRemoval(
    groupId: string,
    removedUserIds: readonly string[],
    epoch?: number,
    opts?: RotateDeliveryKeyOptions,
  ): Promise<DeliveryKeyRotationOutcome> {
    return rotateGroupDeliveryKeyOnRemoval(this.host, groupId, removedUserIds, epoch, opts);
  }

  /** SEC-71: set/rename the group title locally (admin-only) and broadcast E2EE group_metadata. */
  async setGroupTitle(
    groupId: string,
    rawName: string,
  ): Promise<{ name: string; updatedAt: number }> {
    return setGroupTitle(this.host, groupId, rawName);
  }

  /** Broadcast own self-attested E2EE member_profile over Sender Keys. */
  async broadcastOwnMemberProfile(groupId: string): Promise<boolean> {
    return broadcastOwnMemberProfile(this.host, groupId);
  }

  /** FEAT-47: broadcast own 1:1 delivery key over a group E2EE Sender Key channel. */
  async broadcastOwnPeerDeliveryKey(groupId: string): Promise<boolean> {
    return broadcastOwnPeerDeliveryKey(this.host, groupId);
  }

  /** FEAT-47: broadcast rotated/current 1:1 delivery key to all active groups we belong to. */
  async broadcastOwnPeerDeliveryKeyToAllGroups(): Promise<void> {
    const groups = await this.deps.groupStore.listGroups();
    for (const g of groups) {
      await broadcastOwnPeerDeliveryKey(this.host, g.id).catch(() => false);
    }
  }

  async requestSenderKeyFrom(
    groupId: string,
    senderUserId: string,
    senderDeviceId: string,
  ): Promise<void> {
    return requestSenderKeyFrom(this.host, groupId, senderUserId, senderDeviceId);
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
    return ingestControlPlaintext(this.host, plaintext, ctx);
  }

  async ingestControlPlaintextDetailed(
    plaintext: string,
    ctx?: ControlPlaintextContext,
  ): Promise<ControlIngestOutcome> {
    return ingestControlPlaintextDetailed(this.host, plaintext, ctx);
  }

  /** @deprecated use ingestControlPlaintext with an authenticated context. */
  async ingestDistribution(
    plaintext: string,
    ctx?: ControlPlaintextContext,
  ): Promise<boolean> {
    return ingestDistribution(this.host, plaintext, ctx);
  }

  setSealedSender(
    svc: SealedSenderService | null,
    resolveTargets: ResolveSealedTargetsFn | null,
  ): void {
    this.sealedSender = svc;
    this.resolveSealedTargets = resolveTargets;
  }

  /** SEC-89: register callback invoked when a valid rotated group delivery key becomes available. */
  setOnDeliveryKeyAvailable(cb: ((groupId: string) => void) | undefined): void {
    this.deps = { ...this.deps, onDeliveryKeyAvailable: cb };
  }

  async encryptAndSendGroupPlaintext(
    groupId: string,
    plaintext: string,
  ): Promise<{ envelopeIds: string[] }> {
    return encryptAndSendGroupPlaintext(this.host, groupId, plaintext);
  }

  /** Run membership-head and MIK hooks for a group plaintext already decrypted via libsignal Sealed Sender. */
  notifyDecryptedGroupPlaintext(groupId: string, senderUserId: string, text: string): void {
    notifyDecryptedGroupPlaintext(this.host, groupId, senderUserId, text);
  }

  async encryptAndSendGroupText(
    groupId: string,
    text: string,
  ): Promise<{ envelopeIds: string[] }> {
    return encryptAndSendGroupText(this.host, groupId, text);
  }

  /** Actor-authenticated membership/control event (E2EE via Sender Keys). */
  async sendGroupControl(
    groupId: string,
    event: GroupControlEvent,
    opts?: { subjectUserId?: string; name?: string },
  ): Promise<{ envelopeIds: string[] }> {
    return sendGroupControl(this.host, groupId, event, opts);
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
    return tryDecryptGroupCiphertext(this.host, args);
  }

  /**
   * Legacy SignalR GroupMembershipChanged handling (used only when the
   * server-truth GroupSyncService cannot reach the API).
   */
  async handleMembershipChanged(payload: {
    groupId: string;
    change: string;
    actorUserId: string;
    subjectUserId?: string | null;
    at?: string | number;
  }): Promise<void> {
    return handleMembershipChanged(this.host, payload);
  }

  /** New linked device: ensure own key exists and request others' keys. */
  async catchUpForLinkedDevice(groupId: string): Promise<void> {
    return catchUpForLinkedDevice(this.host, groupId);
  }

  /** Ask every other active member device for its current sender key. */
  async requestCatchUp(groupId: string): Promise<void> {
    return requestCatchUp(this.host, groupId);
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
    return applyVerifiedGroupControl(this.host, args);
  }

  async insertSystemNotice(groupId: string, text: string, dedupeKey: string): Promise<void> {
    return insertSystemNotice(this.host, groupId, text, dedupeKey);
  }
}
