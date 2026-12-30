import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import { secureRandomBytes } from "@/lib/crypto/fast-crypto";
import type { IPirStatusStore, OwnPirStatusRecord } from "@/lib/db/pir-status-store";
import { normalizeServerDomain } from "@/lib/federation/handle-parser";
import {
  isNewerProfileRevision,
  parseProfileControl,
  PROFILE_CONTROL_TYPE,
  serializeProfileControl,
} from "@/lib/protocol/profile-payload";
import type { PirContactTarget, StatusKeyProvider, StatusVisibility } from "./pir-status-types";
import type {
  PirStatusAudienceDeps,
  PirStatusDistributionDeps,
  PirStatusSlotApi,
  PirStatusTransportDeps,
} from "./pir-status-distribution-types";

export type {
  PirStatusAudienceDeps,
  PirStatusDistributionDeps,
  PirStatusSlotApi,
  PirStatusTransportDeps,
};

const STATUS_KEY_BYTES = 32;

/**
 * Separate 32-byte PIR status key provider backed by IPirStatusStore (SQLCipher).
 * Completely independent of profile photo keys.
 */
export function createPirStatusKeyProvider(
  store: Pick<IPirStatusStore, "getOwn" | "getPeer">,
): StatusKeyProvider {
  return {
    async getOwnProfileKey(): Promise<Uint8Array | null> {
      const own = await store.getOwn();
      return own.statusKey && own.statusKey.length === STATUS_KEY_BYTES ? own.statusKey : null;
    },
    async getContactProfileKey(userId: string): Promise<Uint8Array | null> {
      const peer = await store.getPeer(userId);
      return peer?.statusKey && peer.statusKey.length === STATUS_KEY_BYTES ? peer.statusKey : null;
    },
  };
}

interface ComputedAudience {
  eligibleUsers: Set<string>;
  safeGroupIds: string[];
  groupMembersByGroup: Map<string, string[]>;
  directUsers: Set<string>;
}

export class PirStatusDistributionManager {
  private readonly clock: () => number;
  private readonly peerTargets = new Map<string, PirContactTarget>();

  constructor(private readonly deps: PirStatusDistributionDeps) {
    this.clock = deps.clock ?? (() => Date.now());
  }

  /** Synchronous snapshot of peers with stored status slot + separate 32-byte status key. */
  getContacts(): readonly PirContactTarget[] {
    return Array.from(this.peerTargets.values());
  }

  async hasPendingSlotDelete(): Promise<boolean> {
    return (await this.deps.store.getOwn()).pendingSlotDelete;
  }

  /** Load persisted peer status targets from SQLCipher into RAM after DB unlock. */
  async hydrate(): Promise<void> {
    const peers = await this.deps.store.listPeers();
    this.peerTargets.clear();
    for (const p of peers) {
      if (p.statusKey.length === STATUS_KEY_BYTES && Number.isSafeInteger(p.statusSlotIndex) && p.statusSlotIndex >= 0) {
        this.peerTargets.set(p.userId, {
          contactId: p.userId,
          slotIndex: p.statusSlotIndex,
          serverDomain: p.statusServerDomain ?? null,
        });
      }
    }
  }

  clearMemory(): void {
    this.peerTargets.clear();
  }

  async clearAll(): Promise<void> {
    this.peerTargets.clear();
    await this.deps.store.clearAll();
  }

  private async resolveLocalServerDomain(): Promise<string | null> {
    try {
      const raw = await this.deps.audience.getLocalServerDomain?.();
      return raw ? normalizeServerDomain(raw) : null;
    } catch {
      return null;
    }
  }

  /**
   * Ensure own separate 32-byte status key and slot index exist and distribute to eligible
   * audience when visibility is "contacts".
   */
  async ensureAndDistribute(visibility: StatusVisibility): Promise<OwnPirStatusRecord> {
    let own = await this.deps.store.getOwn();
    if (visibility === "nobody") return own;

    const identity = await this.deps.audience.getLocalIdentity();
    const resolvedDomain = await this.resolveLocalServerDomain();
    let changed = false;

    if (!own.statusKey || own.statusKey.length !== STATUS_KEY_BYTES) {
      own = {
        ...own,
        statusKey: secureRandomBytes(STATUS_KEY_BYTES),
        statusRev: own.statusRev + 1,
        authorDeviceId: identity?.deviceId ?? own.authorDeviceId,
        statusServerDomain: resolvedDomain ?? own.statusServerDomain,
        updatedAt: this.clock(),
      };
      changed = true;
    }
    if (own.statusSlotIndex === null) {
      try {
        const slotIndex = await this.deps.slotApi.getMySlotIndex();
        own = {
          ...own,
          statusSlotIndex: slotIndex,
          statusRev: Math.max(1, own.statusRev),
          authorDeviceId: identity?.deviceId ?? own.authorDeviceId,
          statusServerDomain: resolvedDomain ?? own.statusServerDomain,
          updatedAt: this.clock(),
        };
        changed = true;
      } catch {
        if (changed) await this.deps.store.saveOwn(own);
        return own;
      }
    } else if (resolvedDomain && own.statusServerDomain !== resolvedDomain) {
      own = {
        ...own,
        statusServerDomain: resolvedDomain,
        statusRev: own.statusRev + 1,
        authorDeviceId: identity?.deviceId ?? own.authorDeviceId,
        updatedAt: this.clock(),
      };
      changed = true;
    }

    if (changed) await this.deps.store.saveOwn(own);
    await this.distributeOwnStatus(own, { sendRevocationsToExcluded: false });
    return own;
  }

  /**
   * Reconciles the server-reported slot index (from fresh GET /v1/status/meta before publish)
   * against stored own_pir_status. If another own device rotated or the server restarted and
   * assigned a different slot index, updates SQLCipher and redistributes to peers.
   */
  async reconcileServerSlotIndex(serverSlotIndex: number, visibility: StatusVisibility): Promise<void> {
    if (visibility !== "contacts") return;
    const own = await this.deps.store.getOwn();
    if (own.pendingSlotDelete || !own.statusKey || own.statusKey.length !== STATUS_KEY_BYTES) return;
    if (own.statusSlotIndex === serverSlotIndex) return;

    const identity = await this.deps.audience.getLocalIdentity();
    const resolvedDomain = await this.resolveLocalServerDomain();
    const updated: OwnPirStatusRecord = {
      ...own,
      statusSlotIndex: serverSlotIndex,
      statusRev: own.statusRev + 1,
      authorDeviceId: identity?.deviceId ?? own.authorDeviceId,
      statusServerDomain: resolvedDomain ?? own.statusServerDomain,
      updatedAt: this.clock(),
    };
    await this.deps.store.saveOwn(updated);
    await this.distributeOwnStatus(updated, { sendRevocationsToExcluded: false });
  }

  /**
   * Rotate own status key + server slot index, revoke removed peers, and redistribute
   * to remaining audience (or revoke everyone if visibility === "nobody"). Offline-safe.
   */
  async rotate(visibility: StatusVisibility): Promise<void> {
    const identity = await this.deps.audience.getLocalIdentity();
    const prev = await this.deps.store.getOwn();
    const nextRev = prev.statusRev + 1;
    const nextKey = secureRandomBytes(STATUS_KEY_BYTES);
    const statusServerDomain = (await this.resolveLocalServerDomain()) ?? prev.statusServerDomain;

    let nextSlotIndex: number | null = null;
    let pendingSlotDelete = false;
    try {
      const rotated = await this.deps.slotApi.rotateSlot();
      nextSlotIndex = typeof rotated === "number" ? rotated : null;
    } catch {
      pendingSlotDelete = true;
    }

    const own: OwnPirStatusRecord = {
      statusKey: nextKey,
      statusSlotIndex: nextSlotIndex,
      statusRev: nextRev,
      authorDeviceId: identity?.deviceId ?? prev.authorDeviceId,
      statusServerDomain,
      pendingRotation: true,
      pendingSlotDelete,
      updatedAt: this.clock(),
    };
    await this.deps.store.saveOwn(own);

    if (pendingSlotDelete) {
      await this.markExcludedForRevocation(visibility, nextRev);
      return;
    }

    const allRevoked = await this.distributeOwnStatus(own, {
      sendRevocationsToExcluded: true,
      revokeAll: visibility === "nobody",
    });
    if (allRevoked) {
      await this.deps.store.saveOwn({ ...own, pendingRotation: false, updatedAt: this.clock() });
    }
  }

  async onContactBlocked(userId: string, visibility: StatusVisibility): Promise<void> {
    this.peerTargets.delete(userId);
    await this.deps.store.deletePeer(userId);
    this.deps.onPeerRemoved?.(userId);

    const shares = await this.deps.store.listShares("user");
    const hadShare = shares.some((s) => s.targetId === userId);
    if (hadShare) {
      await this.rotate(visibility);
    }
  }

  async onContactUnblocked(userId: string, visibility: StatusVisibility): Promise<void> {
    if (visibility !== "contacts") return;
    const audience = await this.computeAudience(visibility);
    if (!audience.eligibleUsers.has(userId)) return;
    await this.ensureAndDistribute(visibility);
  }

  async onOwnDeviceRemoved(deviceId: string, visibility: StatusVisibility): Promise<void> {
    await this.deps.store.deleteShare("own_device", deviceId);
    await this.rotate(visibility);
  }

  async hasCachedPeerStatus(userId: string): Promise<boolean> {
    if (this.peerTargets.has(userId)) return true;
    const peer = await this.deps.store.getPeer(userId);
    return peer !== null;
  }

  async onPeerBecameEligible(_userId: string, visibility: StatusVisibility): Promise<void> {
    if (visibility !== "contacts") return;
    await this.ensureAndDistribute(visibility);
  }

  async onAccessPossiblyLost(userId: string, visibility: StatusVisibility): Promise<void> {
    const shares = await this.deps.store.listShares("user");
    const hadShare = shares.some((s) => s.targetId === userId);
    if (!hadShare) return;

    const audience = await this.computeAudience(visibility);
    if (!audience.eligibleUsers.has(userId)) {
      await this.rotate(visibility);
    }
  }

  async flushPending(visibility: StatusVisibility): Promise<void> {
    let own = await this.deps.store.getOwn();
    if (own.pendingSlotDelete) {
      try {
        const rotated = await this.deps.slotApi.rotateSlot();
        own = {
          ...own,
          statusSlotIndex: typeof rotated === "number" ? rotated : own.statusSlotIndex,
          pendingSlotDelete: false,
          updatedAt: this.clock(),
        };
        await this.deps.store.saveOwn(own);
      } catch {
        return;
      }
    }

    if (own.pendingRotation) {
      const allRevoked = await this.distributeOwnStatus(own, {
        sendRevocationsToExcluded: true,
        revokeAll: visibility === "nobody",
      });
      if (allRevoked) {
        own = { ...own, pendingRotation: false, updatedAt: this.clock() };
        await this.deps.store.saveOwn(own);
      }
      return;
    }

    // Retry any leftover revoke_pending user shares
    const userShares = await this.deps.store.listShares("user");
    const revokePending = userShares.filter((s) => s.state === "revoke_pending");
    if (revokePending.length > 0) {
      await this.sendRevocations(revokePending.map((s) => s.targetId), Math.max(1, own.statusRev));
    }

    // Retry pending user shares if visibility is "contacts" and own key+slot exist
    const pendingUsers = userShares.filter((s) => s.state === "pending");
    if (visibility === "contacts" && own.statusKey && own.statusSlotIndex !== null && pendingUsers.length > 0) {
      const audience = await this.computeAudience(visibility);
      const wire = await this.buildShareWire(own);
      if (wire) {
        for (const sh of pendingUsers) {
          if (!audience.eligibleUsers.has(sh.targetId)) {
            await this.deps.store.deleteShare("user", sh.targetId);
            continue;
          }
          try {
            await this.deps.transport.sendDirectControl(sh.targetId, wire);
            await this.deps.store.upsertShare({
              targetKind: "user",
              targetId: sh.targetId,
              statusRev: own.statusRev,
              state: "sent",
              updatedAt: this.clock(),
            });
          } catch {
            // Stays pending for next retry.
          }
        }
      }
    }

    // Retry own-device pending & revoke_pending shares
    const ownShares = await this.deps.store.listShares("own_device");
    const activeIds = new Set(await this.deps.audience.listActiveOwnDeviceIds());
    const identity = await this.deps.audience.getLocalIdentity();

    for (const sh of ownShares.filter((s) => s.state === "revoke_pending")) {
      if (!activeIds.has(sh.targetId)) {
        await this.deps.store.deleteShare("own_device", sh.targetId);
        continue;
      }
      if (!identity) continue;
      const rev = Math.max(1, own.statusRev);
      const revokeWire = serializeProfileControl({
        type: PROFILE_CONTROL_TYPE,
        rev,
        dev: identity.deviceId,
        statusRev: rev,
        statusSlotIndex: null,
        statusKey: null,
      });
      try {
        await this.deps.transport.sendOwnDeviceControl(sh.targetId, revokeWire);
        await this.deps.store.deleteShare("own_device", sh.targetId);
      } catch {
        // Stays revoke_pending.
      }
    }

    const pendingOwn = ownShares.filter((s) => s.state === "pending");
    if (pendingOwn.length > 0 && own.statusKey && own.statusSlotIndex !== null) {
      const wire = await this.buildShareWire(own);
      for (const sh of pendingOwn) {
        if (!activeIds.has(sh.targetId)) {
          await this.deps.store.deleteShare("own_device", sh.targetId);
          continue;
        }
        if (!wire) continue;
        try {
          await this.deps.transport.sendOwnDeviceControl(sh.targetId, wire);
          await this.deps.store.upsertShare({
            targetKind: "own_device",
            targetId: sh.targetId,
            statusRev: own.statusRev,
            state: "sent",
            updatedAt: this.clock(),
          });
        } catch {
          // Stays pending.
        }
      }
    }
  }

  /**
   * Handles incoming `gdot.profile.v1` status fields from both 1:1 and group channels in parity.
   * Only accepts shares from known peers (accepted 1:1 contacts or active group members, not blocked).
   * Returns true if the message carried status fields (consumed silently).
   */
  async handleIncomingControl(
    plaintext: string,
    ctx: { senderUserId?: string; senderDeviceId: string; channel: "direct" | "group"; groupId?: string },
  ): Promise<boolean> {
    const parsed = parseProfileControl(plaintext);
    if (!parsed || parsed.statusRev === undefined) return false;
    const senderUserId = ctx.senderUserId;
    if (!senderUserId) return true;

    const identity = await this.deps.audience.getLocalIdentity();
    if (identity && senderUserId === identity.userId) {
      if (ctx.channel !== "direct" || ctx.senderDeviceId === identity.deviceId) return true;
      const current = await this.deps.store.getOwn();
      if (
        !isNewerProfileRevision(
          { rev: parsed.statusRev, dev: parsed.dev },
          { rev: current.statusRev, dev: current.authorDeviceId },
        )
      ) {
        return true;
      }
      await this.deps.store.saveOwn({
        ...current,
        statusKey: parsed.statusKey ? base64ToBytes(parsed.statusKey) : null,
        statusSlotIndex: parsed.statusSlotIndex ?? null,
        statusRev: parsed.statusRev,
        authorDeviceId: parsed.dev,
        statusServerDomain: parsed.statusServerDomain ?? null,
        pendingRotation: false,
        pendingSlotDelete: false,
        updatedAt: this.clock(),
      });
      return true;
    }

    const blocked = await this.deps.blockedSenderStore.isBlocked({
      senderUserId,
      senderDeviceId: ctx.senderDeviceId,
    });
    if (blocked) return true;

    const existing = await this.deps.store.getPeer(senderUserId);
    if (
      existing &&
      !isNewerProfileRevision(
        { rev: parsed.statusRev, dev: parsed.dev },
        { rev: existing.statusRev, dev: existing.senderDeviceId },
      )
    ) {
      return true;
    }

    if (
      parsed.statusKey === null ||
      parsed.statusSlotIndex === null ||
      parsed.statusKey === undefined ||
      parsed.statusSlotIndex === undefined
    ) {
      this.peerTargets.delete(senderUserId);
      await this.deps.store.deletePeer(senderUserId);
      this.deps.onPeerRemoved?.(senderUserId);
      return true;
    }

    // Known-peer check (accepted 1:1 contact or active group member; never unknown/pending requesters)
    const isKnown = await this.isKnownAcceptedOrGroupPeer(senderUserId);
    if (!isKnown) return true;

    const statusKey = base64ToBytes(parsed.statusKey);
    const serverDomain = parsed.statusServerDomain ?? null;
    await this.deps.store.upsertPeer({
      userId: senderUserId,
      statusKey,
      statusSlotIndex: parsed.statusSlotIndex,
      statusRev: parsed.statusRev,
      senderDeviceId: parsed.dev,
      statusServerDomain: serverDomain,
      updatedAt: this.clock(),
    });
    this.peerTargets.set(senderUserId, {
      contactId: senderUserId,
      slotIndex: parsed.statusSlotIndex,
      serverDomain,
    });
    return true;
  }

  /**
   * Option B: silently handles a `gdot.profile.v1` status revocation from a sender with
   * no shared chat/group. Deletes cached slot+key and live status without creating a message request.
   */
  async handleStrangerRevocation(
    plaintext: string,
    ctx: { senderUserId?: string; senderDeviceId: string },
  ): Promise<boolean> {
    if (plaintext.length === 0 || plaintext.length > 4096) return false;
    const parsed = parseProfileControl(plaintext);
    if (!parsed || parsed.statusRev === undefined || parsed.statusKey !== null || parsed.statusSlotIndex !== null) {
      return false;
    }
    const senderUserId = ctx.senderUserId;
    if (!senderUserId) return false;
    const blocked = await this.deps.blockedSenderStore.isBlocked({
      senderUserId,
      senderDeviceId: ctx.senderDeviceId,
    });
    if (blocked) return true;

    const existing = await this.deps.store.getPeer(senderUserId);
    if (
      existing &&
      !isNewerProfileRevision(
        { rev: parsed.statusRev, dev: parsed.dev },
        { rev: existing.statusRev, dev: existing.senderDeviceId },
      )
    ) {
      return true;
    }
    this.peerTargets.delete(senderUserId);
    if (existing) {
      await this.deps.store.deletePeer(senderUserId);
    }
    this.deps.onPeerRemoved?.(senderUserId);
    return true;
  }

  private async isKnownAcceptedOrGroupPeer(userId: string): Promise<boolean> {
    const accepted = await this.deps.audience.listAcceptedConversationPeerIds();
    if (accepted.includes(userId)) return true;
    const groups = await this.deps.audience.listActiveGroupMemberIds();
    return groups.some((g) => g.userIds.includes(userId));
  }

  private async computeAudience(visibility: StatusVisibility): Promise<ComputedAudience> {
    const empty: ComputedAudience = {
      eligibleUsers: new Set(),
      safeGroupIds: [],
      groupMembersByGroup: new Map(),
      directUsers: new Set(),
    };
    if (visibility === "nobody") return empty;

    const [identity, blockedList, acceptedPeers, groups] = await Promise.all([
      this.deps.audience.getLocalIdentity(),
      this.deps.audience.listBlockedUserIds(),
      this.deps.audience.listAcceptedConversationPeerIds(),
      this.deps.audience.listActiveGroupMemberIds(),
    ]);
    const selfId = identity?.userId ?? null;
    const blocked = new Set(blockedList);
    const eligibleUsers = new Set<string>();
    const directUsers = new Set<string>();
    const safeGroupIds: string[] = [];
    const groupMembersByGroup = new Map<string, string[]>();

    for (const uid of acceptedPeers) {
      if (!uid || uid === selfId || blocked.has(uid)) continue;
      eligibleUsers.add(uid);
      directUsers.add(uid);
    }

    for (const g of groups) {
      const hasBlockedMember = g.userIds.some((u) => blocked.has(u));
      const eligibleInGroup = g.userIds.filter((u) => u && u !== selfId && !blocked.has(u));
      for (const uid of eligibleInGroup) eligibleUsers.add(uid);
      if (!hasBlockedMember && eligibleInGroup.length > 0) {
        safeGroupIds.push(g.groupId);
        groupMembersByGroup.set(g.groupId, eligibleInGroup);
      } else {
        for (const uid of eligibleInGroup) directUsers.add(uid);
      }
    }

    return { eligibleUsers, safeGroupIds, groupMembersByGroup, directUsers };
  }

  private async markExcludedForRevocation(visibility: StatusVisibility, rev: number): Promise<void> {
    const audience = await this.computeAudience(visibility);
    const prevShares = await this.deps.store.listShares("user");
    const now = this.clock();
    for (const sh of prevShares) {
      if (visibility === "nobody" || !audience.eligibleUsers.has(sh.targetId)) {
        await this.deps.store.upsertShare({
          targetKind: "user",
          targetId: sh.targetId,
          statusRev: rev,
          state: "revoke_pending",
          updatedAt: now,
        });
      }
    }
  }

  private async buildShareWire(own: OwnPirStatusRecord): Promise<string | null> {
    if (!own.statusKey || own.statusKey.length !== STATUS_KEY_BYTES || own.statusSlotIndex === null) {
      return null;
    }
    const identity = await this.deps.audience.getLocalIdentity();
    const dev = identity?.deviceId ?? own.authorDeviceId;
    if (!dev) return null;
    const rev = Math.max(1, own.statusRev);
    return serializeProfileControl({
      type: PROFILE_CONTROL_TYPE,
      rev,
      dev,
      statusRev: rev,
      statusSlotIndex: own.statusSlotIndex,
      statusKey: bytesToBase64(own.statusKey),
      statusServerDomain: own.statusServerDomain,
    });
  }

  private async sendRevocations(peerIds: string[], rev: number): Promise<boolean> {
    if (peerIds.length === 0) return true;
    const identity = await this.deps.audience.getLocalIdentity();
    if (!identity) return false;
    const revokeWire = serializeProfileControl({
      type: PROFILE_CONTROL_TYPE,
      rev,
      dev: identity.deviceId,
      statusRev: rev,
      statusSlotIndex: null,
      statusKey: null,
    });
    const now = this.clock();
    let allOk = true;
    for (const uid of peerIds) {
      try {
        await this.deps.transport.sendDirectControl(uid, revokeWire);
        await this.deps.store.deleteShare("user", uid);
      } catch {
        allOk = false;
        await this.deps.store.upsertShare({
          targetKind: "user",
          targetId: uid,
          statusRev: rev,
          state: "revoke_pending",
          updatedAt: now,
        });
      }
    }
    return allOk;
  }

  private async distributeOwnStatus(
    own: OwnPirStatusRecord,
    opts: { sendRevocationsToExcluded: boolean; revokeAll?: boolean },
  ): Promise<boolean> {
    const rev = Math.max(1, own.statusRev);
    const visibility: StatusVisibility = opts.revokeAll ? "nobody" : "contacts";
    const audience = await this.computeAudience(visibility);
    const prevShares = await this.deps.store.listShares("user");
    const prevByPeer = new Map(prevShares.map((s) => [s.targetId, s]));

    let allRevoked = true;
    if (opts.sendRevocationsToExcluded) {
      const excluded = prevShares
        .filter((s) => opts.revokeAll || !audience.eligibleUsers.has(s.targetId))
        .map((s) => s.targetId);
      allRevoked = await this.sendRevocations(excluded, rev);
    }

    if (opts.revokeAll) {
      const ownRevoked = await this.syncToOwnDevices(own, true);
      return allRevoked && ownRevoked;
    }

    const wire = await this.buildShareWire(own);
    if (!wire) return allRevoked;

    const now = this.clock();
    const sentViaGroup = new Set<string>();

    for (const groupId of audience.safeGroupIds) {
      const members = audience.groupMembersByGroup.get(groupId) ?? [];
      const needsSend = members.some((uid) => {
        const prev = prevByPeer.get(uid);
        return !prev || prev.state !== "sent" || prev.statusRev < rev;
      });
      if (!needsSend) {
        for (const uid of members) sentViaGroup.add(uid);
        continue;
      }
      try {
        await this.deps.transport.sendGroupControl(groupId, wire);
        for (const uid of members) {
          sentViaGroup.add(uid);
          await this.deps.store.upsertShare({
            targetKind: "user",
            targetId: uid,
            statusRev: rev,
            state: "sent",
            updatedAt: now,
          });
        }
      } catch {
        // Fallback to direct 1:1 delivery below.
      }
    }

    for (const uid of audience.eligibleUsers) {
      if (sentViaGroup.has(uid)) continue;
      const prev = prevByPeer.get(uid);
      if (prev && prev.state === "sent" && prev.statusRev >= rev) continue;
      try {
        await this.deps.transport.sendDirectControl(uid, wire);
        await this.deps.store.upsertShare({
          targetKind: "user",
          targetId: uid,
          statusRev: rev,
          state: "sent",
          updatedAt: now,
        });
      } catch {
        await this.deps.store.upsertShare({
          targetKind: "user",
          targetId: uid,
          statusRev: rev,
          state: "pending",
          updatedAt: now,
        });
      }
    }

    await this.syncToOwnDevices(own, false);
    return allRevoked;
  }

  private async syncToOwnDevices(own: OwnPirStatusRecord, revoke: boolean): Promise<boolean> {
    const identity = await this.deps.audience.getLocalIdentity();
    if (!identity) return true;
    const ownDevices = await this.deps.audience.listActiveOwnDeviceIds();
    const targets = ownDevices.filter((d) => d && d !== identity.deviceId);
    if (targets.length === 0) return true;

    const rev = Math.max(1, own.statusRev);
    const wire = revoke
      ? serializeProfileControl({
          type: PROFILE_CONTROL_TYPE,
          rev,
          dev: identity.deviceId,
          statusRev: rev,
          statusSlotIndex: null,
          statusKey: null,
        })
      : await this.buildShareWire(own);
    if (!wire) return true;

    const now = this.clock();
    let allOk = true;
    for (const devId of targets) {
      try {
        await this.deps.transport.sendOwnDeviceControl(devId, wire);
        if (revoke) {
          await this.deps.store.deleteShare("own_device", devId);
        } else {
          await this.deps.store.upsertShare({
            targetKind: "own_device",
            targetId: devId,
            statusRev: rev,
            state: "sent",
            updatedAt: now,
          });
        }
      } catch {
        allOk = false;
        await this.deps.store.upsertShare({
          targetKind: "own_device",
          targetId: devId,
          statusRev: rev,
          state: revoke ? "revoke_pending" : "pending",
          updatedAt: now,
        });
      }
    }
    return allOk;
  }
}
