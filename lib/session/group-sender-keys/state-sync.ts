/**
 * E2EE group state control handlers (`member_profile` and `group_metadata`).
 *
 * Shared by both 1:1 Signal catch-up/distribution (`shareGroupStateWithDevice`)
 * and Sender Key broadcast (`setGroupTitle`, `broadcastOwnMemberProfile`).
 */
import { emitGroupStateChanged } from "@/lib/chat/group-state-bus";
import { normalizeServerDomain } from "@/lib/federation/handle-parser";
import { replayMembership } from "@/lib/identity/group-membership";
import {
  sanitizeGroupTitle,
  serializeGroupMetadata,
  serializeMemberProfile,
  serializePeerDeliveryKey,
  type GroupMetadataWire,
  type MemberProfileWire,
  type PeerDeliveryKeyWire,
} from "@/lib/session/group-state-payload";
import { encryptAndSendGroupPlaintext } from "./messaging";
import {
  isUnverifiedDevice,
  type ControlPlaintextContext,
  type GroupSenderKeyHost,
  type SenderKeyRejectReason,
} from "./types";

export async function resolveActiveMemberState(
  host: GroupSenderKeyHost,
  groupId: string,
  userId: string,
): Promise<{ active: boolean; role: string; isQuarantined: boolean }> {
  const deps = host.getDeps();
  const members = await deps.groupStore.listMembers(groupId, false);
  const row = members.find((m) => m.userId === userId);
  if (!row) return { active: false, role: "", isQuarantined: false };
  const isQuarantined = row.authState === "quarantine";
  const active = row.leftAt == null && !isQuarantined;
  return { active, role: row.role, isQuarantined };
}

/**
 * Verify `userId` is an active admin. When signed membership ops exist for the
 * group, authority is derived directly from `replayMembership`; otherwise falls
 * back to the local active non-quarantined member row.
 */
export async function isVerifiedActiveAdmin(
  host: GroupSenderKeyHost,
  groupId: string,
  userId: string,
): Promise<boolean> {
  const deps = host.getDeps();
  const memberState = await resolveActiveMemberState(host, groupId, userId);
  if (!memberState.active || memberState.isQuarantined) return false;
  if (deps.groupStore.listMembershipOps) {
    const ops = await deps.groupStore.listMembershipOps(groupId);
    if (ops.length > 0) {
      try {
        const chain = replayMembership(ops.map((o) => o.body));
        const cm = chain.members.find((m) => m.userId === userId);
        return !!cm && cm.active && cm.role === "admin";
      } catch {
        return false;
      }
    }
  }
  return memberState.role === "admin";
}

function notifyChanged(host: GroupSenderKeyHost, groupId: string): void {
  emitGroupStateChanged(groupId);
  host.getDeps().onGroupStateChanged?.(groupId);
}

/**
 * Handle an incoming E2EE `member_profile` payload.
 * Enforces self-attestation (`wire.userId === ctx.senderUserId`), active
 * non-quarantined membership, and strict `updatedAt` monotonicity.
 */
export async function handleIncomingMemberProfile(
  host: GroupSenderKeyHost,
  wire: MemberProfileWire,
  ctx?: ControlPlaintextContext,
): Promise<{ accepted: boolean; reason?: SenderKeyRejectReason }> {
  const deps = host.getDeps();
  if (!ctx) return { accepted: false, reason: "no_context" };
  if (ctx.channel === "group" && ctx.groupId && ctx.groupId !== wire.groupId) {
    return { accepted: false, reason: "group_mismatch" };
  }
  if (wire.userId !== ctx.senderUserId) {
    return { accepted: false, reason: "sender_mismatch" };
  }
  if (wire.userId === deps.localUserId && ctx.senderDeviceId === deps.localDeviceId) {
    return { accepted: false, reason: "own_key" };
  }
  const senderState = await resolveActiveMemberState(host, wire.groupId, ctx.senderUserId);
  if (senderState.isQuarantined) return { accepted: false, reason: "sender_quarantined" };
  if (!senderState.active) return { accepted: false, reason: "sender_not_member" };

  const selfState = await resolveActiveMemberState(host, wire.groupId, deps.localUserId);
  if (!selfState.active) return { accepted: false, reason: "self_not_member" };

  const members = await deps.groupStore.listMembers(wire.groupId, false);
  const existing = members.find((m) => m.userId === wire.userId);
  if (!existing) return { accepted: false, reason: "sender_not_member" };

  const prevAt = existing.usernameUpdatedAt ?? 0;
  if (wire.updatedAt <= prevAt) {
    return { accepted: false, reason: "stale_update" };
  }

  // Keep authoritative serverDomain from federation/sync when already known so a
  // sender cannot spoof another server's domain pill.
  const keepDomain =
    existing.serverDomain !== undefined && existing.serverDomain !== null
      ? existing.serverDomain
      : (normalizeServerDomain(wire.serverDomain ?? null) ?? undefined);

  if (deps.groupStore.setMemberUsername) {
    await deps.groupStore.setMemberUsername(
      wire.groupId,
      wire.userId,
      wire.username,
      "self_e2ee",
      wire.updatedAt,
      keepDomain,
    );
  } else {
    await deps.groupStore.upsertMember({
      ...existing,
      username: wire.username,
      usernameSource: "self_e2ee",
      usernameUpdatedAt: wire.updatedAt,
      ...(keepDomain !== undefined ? { serverDomain: keepDomain } : {}),
    });
  }
  notifyChanged(host, wire.groupId);
  return { accepted: true };
}

/**
 * Handle an incoming E2EE `group_metadata` payload.
 * Enforces active admin authority verified against the signed membership chain
 * and strict `updatedAt` monotonicity.
 */
export async function handleIncomingGroupMetadata(
  host: GroupSenderKeyHost,
  wire: GroupMetadataWire,
  ctx?: ControlPlaintextContext,
): Promise<{ accepted: boolean; reason?: SenderKeyRejectReason }> {
  const deps = host.getDeps();
  if (!ctx) return { accepted: false, reason: "no_context" };
  if (ctx.channel === "group" && ctx.groupId && ctx.groupId !== wire.groupId) {
    return { accepted: false, reason: "group_mismatch" };
  }

  const senderState = await resolveActiveMemberState(host, wire.groupId, ctx.senderUserId);
  if (senderState.isQuarantined) return { accepted: false, reason: "sender_quarantined" };
  if (!senderState.active) return { accepted: false, reason: "sender_not_member" };

  const selfState = await resolveActiveMemberState(host, wire.groupId, deps.localUserId);
  if (!selfState.active) return { accepted: false, reason: "self_not_member" };

  const isAdmin = await isVerifiedActiveAdmin(host, wire.groupId, ctx.senderUserId);
  if (!isAdmin) return { accepted: false, reason: "not_admin" };

  const group = await deps.groupStore.getGroup(wire.groupId);
  if (!group) return { accepted: false, reason: "self_not_member" };

  const prevAt = group.titleUpdatedAt ?? 0;
  if (wire.updatedAt <= prevAt) {
    return { accepted: false, reason: "stale_update" };
  }

  if (deps.groupStore.setGroupTitle) {
    await deps.groupStore.setGroupTitle(wire.groupId, wire.name, wire.updatedAt, ctx.senderUserId);
  } else {
    await deps.groupStore.upsertGroup({
      ...group,
      title: wire.name,
      titleUpdatedAt: wire.updatedAt,
      titleActorUserId: ctx.senderUserId,
    });
  }
  notifyChanged(host, wire.groupId);
  return { accepted: true };
}

export async function buildOwnMemberProfilePlaintext(
  host: GroupSenderKeyHost,
  groupId: string,
): Promise<string | null> {
  const deps = host.getDeps();
  if (!deps.localUserId || !deps.localUsername) return null;
  const rawName = await deps.localUsername().catch(() => null);
  if (!rawName) return null;
  const domain = deps.localServerDomain
    ? normalizeServerDomain((await deps.localServerDomain().catch(() => null)) ?? null)
    : null;
  const members = await deps.groupStore.listMembers(groupId, false).catch(() => []);
  const mine = members.find((m) => m.userId === deps.localUserId);
  const now = host.clock();
  const prevAt = mine?.usernameUpdatedAt ?? 0;
  // Reuse the stored timestamp when our own username hasn't changed so replays stay idempotent.
  const sameName =
    mine?.usernameSource === "self_e2ee" &&
    mine.username.toLowerCase() === rawName.trim().toLowerCase() &&
    prevAt > 0;
  const updatedAt = sameName ? prevAt : Math.max(now, prevAt + 1);
  try {
    const wire = serializeMemberProfile({
      groupId,
      userId: deps.localUserId,
      username: rawName,
      serverDomain: domain,
      updatedAt,
    });
    if (!sameName && mine) {
      if (deps.groupStore.setMemberUsername) {
        await deps.groupStore.setMemberUsername(
          groupId,
          deps.localUserId,
          rawName.trim().toLowerCase(),
          "self_e2ee",
          updatedAt,
          mine.serverDomain ?? null,
        );
      }
    }
    return wire;
  } catch {
    return null;
  }
}

export async function buildGroupMetadataPlaintext(
  host: GroupSenderKeyHost,
  groupId: string,
): Promise<string | null> {
  const deps = host.getDeps();
  if (!deps.localUserId) return null;
  const group = await deps.groupStore.getGroup(groupId).catch(() => null);
  const title = sanitizeGroupTitle(group?.title ?? null);
  if (!title) return null;
  if (!(await isVerifiedActiveAdmin(host, groupId, deps.localUserId))) return null;
  const updatedAt = group?.titleUpdatedAt && group.titleUpdatedAt > 0
    ? group.titleUpdatedAt
    : Math.max(host.clock(), 1);
  try {
    return serializeGroupMetadata({ groupId, name: title, updatedAt });
  } catch {
    return null;
  }
}

/** Best-effort 1:1 Signal delivery of own `member_profile` + admin `group_metadata`. */
export async function shareGroupStateWithDevice(
  host: GroupSenderKeyHost,
  groupId: string,
  recipientUserId: string,
  recipientDeviceId: string,
): Promise<void> {
  const deps = host.getDeps();
  const profilePt = await buildOwnMemberProfilePlaintext(host, groupId);
  if (profilePt) {
    try {
      await deps.distribute({ recipientUserId, recipientDeviceId, plaintext: profilePt });
    } catch (e) {
      if (!isUnverifiedDevice(e)) {
        // Non-fatal: SKD delivery already succeeded; next catch-up retries.
      }
    }
  }
  const metaPt = await buildGroupMetadataPlaintext(host, groupId);
  if (metaPt) {
    try {
      await deps.distribute({ recipientUserId, recipientDeviceId, plaintext: metaPt });
    } catch (e) {
      if (!isUnverifiedDevice(e)) {
        // Non-fatal: SKD delivery already succeeded; next catch-up retries.
      }
    }
  }
  const { buildGroupDeliveryKeyPlaintext } = await import("./delivery-key-rotation");
  const dkeyPt = await buildGroupDeliveryKeyPlaintext(host, groupId);
  if (dkeyPt) {
    try {
      await deps.distribute({ recipientUserId, recipientDeviceId, plaintext: dkeyPt });
    } catch (e) {
      if (!isUnverifiedDevice(e)) {
        // Non-fatal: SKD delivery already succeeded; next catch-up retries.
      }
    }
  }
  // FEAT-47: share our 1:1 delivery key ONLY with verified, active, non-quarantined members.
  const peerDkPt = await buildOwnPeerDeliveryKeyPlaintext(host, groupId);
  if (peerDkPt) {
    const recState = await resolveActiveMemberState(host, groupId, recipientUserId);
    const allowed =
      recState.active &&
      !recState.isQuarantined &&
      (recipientUserId === deps.localUserId || !deps.shouldShareWith || (await deps.shouldShareWith(groupId, recipientUserId)));
    if (allowed) {
      try {
        await deps.distribute({ recipientUserId, recipientDeviceId, plaintext: peerDkPt });
      } catch (e) {
        if (!isUnverifiedDevice(e)) {
          // Non-fatal: next catch-up or broadcast retries.
        }
      }
    }
  }
}

/** Set (create or rename) the E2EE group title as an active admin and broadcast over Sender Keys. */
export async function setGroupTitle(
  host: GroupSenderKeyHost,
  groupId: string,
  rawName: string,
): Promise<{ name: string; updatedAt: number }> {
  const name = sanitizeGroupTitle(rawName);
  if (!name) throw new Error("Group name must be 1–100 characters");
  const deps = host.getDeps();
  if (!deps.localUserId) throw new Error("Not signed in");
  const isAdmin = await isVerifiedActiveAdmin(host, groupId, deps.localUserId);
  if (!isAdmin) throw new Error("Only an active group admin can set the group name");
  const group = await deps.groupStore.getGroup(groupId);
  if (!group) throw new Error("Group not found locally");
  const updatedAt = Math.max(host.clock(), (group.titleUpdatedAt ?? 0) + 1);
  if (deps.groupStore.setGroupTitle) {
    await deps.groupStore.setGroupTitle(groupId, name, updatedAt, deps.localUserId);
  } else {
    await deps.groupStore.upsertGroup({
      ...group,
      title: name,
      titleUpdatedAt: updatedAt,
      titleActorUserId: deps.localUserId,
    });
  }
  notifyChanged(host, groupId);
  const wire = serializeGroupMetadata({ groupId, name, updatedAt });
  // Broadcast over E2EE Sender Keys so all current members update immediately.
  try {
    await encryptAndSendGroupPlaintext(host, groupId, wire);
  } catch {
    // Saved locally; catch-up / next SKD share re-delivers to members over 1:1 Signal.
  }
  return { name, updatedAt };
}

const lastOwnPeerDkSentAt = new WeakMap<GroupSenderKeyHost, number>();

/** FEAT-47: build our own 1:1 delivery key payload to share inside an E2EE group channel. */
export async function buildOwnPeerDeliveryKeyPlaintext(
  host: GroupSenderKeyHost,
  groupId: string,
): Promise<string | null> {
  const deps = host.getDeps();
  if (!deps.localUserId || !deps.localDeviceId) return null;
  const selfState = await resolveActiveMemberState(host, groupId, deps.localUserId);
  if (!selfState.active || selfState.isQuarantined) return null;
  let keyBase64: string | null = null;
  if (deps.getOwnDeliveryKey) {
    keyBase64 = await deps.getOwnDeliveryKey();
  } else {
    const sealed = host.getSealedSender();
    if (sealed) keyBase64 = await sealed.getOwnDeliveryKeyBase64();
  }
  if (!keyBase64) return null;
  const prev = lastOwnPeerDkSentAt.get(host) ?? 0;
  const updatedAt = Math.max(host.clock(), prev + 1);
  lastOwnPeerDkSentAt.set(host, updatedAt);
  try {
    return serializePeerDeliveryKey({
      groupId,
      userId: deps.localUserId,
      deviceId: deps.localDeviceId,
      keyBase64,
      updatedAt,
    });
  } catch {
    return null;
  }
}

/**
 * FEAT-47: handle an incoming E2EE peer_delivery_key shared inside a group.
 * Requires authenticated sender === wire.(userId, deviceId), active non-quarantined
 * sender and self, unblocked sender, and newest-wins storage.
 */
export async function handleIncomingPeerDeliveryKey(
  host: GroupSenderKeyHost,
  wire: PeerDeliveryKeyWire,
  ctx?: ControlPlaintextContext,
): Promise<{ accepted: boolean; reason?: SenderKeyRejectReason }> {
  const deps = host.getDeps();
  if (!ctx) return { accepted: false, reason: "no_context" };
  if (ctx.channel === "group" && ctx.groupId && ctx.groupId !== wire.groupId) {
    return { accepted: false, reason: "group_mismatch" };
  }
  if (wire.userId !== ctx.senderUserId || wire.deviceId !== ctx.senderDeviceId) {
    return { accepted: false, reason: "sender_mismatch" };
  }
  if (wire.userId === deps.localUserId && wire.deviceId === deps.localDeviceId) {
    return { accepted: false, reason: "own_key" };
  }
  const senderState = await resolveActiveMemberState(host, wire.groupId, ctx.senderUserId);
  if (senderState.isQuarantined) return { accepted: false, reason: "sender_quarantined" };
  if (!senderState.active) return { accepted: false, reason: "sender_not_member" };

  const selfState = await resolveActiveMemberState(host, wire.groupId, deps.localUserId);
  if (!selfState.active || selfState.isQuarantined) {
    return { accepted: false, reason: "self_not_member" };
  }
  if (deps.isBlockedSender && (await deps.isBlockedSender({ senderUserId: ctx.senderUserId, senderDeviceId: ctx.senderDeviceId }))) {
    return { accepted: false, reason: "sender_blocked" };
  }

  let stored = false;
  if (deps.onPeerDeliveryKey) {
    stored = await deps.onPeerDeliveryKey({
      groupId: wire.groupId,
      userId: wire.userId,
      deviceId: wire.deviceId,
      keyBase64: wire.keyBase64,
      updatedAt: wire.updatedAt,
    });
  } else {
    const sealed = host.getSealedSender();
    if (sealed) {
      stored = await sealed.rememberPeerDeliveryKey(wire.deviceId, wire.keyBase64, wire.updatedAt);
    }
  }
  return stored ? { accepted: true } : { accepted: false, reason: "stale_update" };
}

/** FEAT-47: broadcast our own 1:1 delivery key over a group E2EE Sender Key channel. */
export async function broadcastOwnPeerDeliveryKey(
  host: GroupSenderKeyHost,
  groupId: string,
): Promise<boolean> {
  const pt = await buildOwnPeerDeliveryKeyPlaintext(host, groupId);
  if (!pt) return false;
  try {
    await encryptAndSendGroupPlaintext(host, groupId, pt);
    return true;
  } catch {
    return false;
  }
}

/** Broadcast own `member_profile` over the group's E2EE Sender Key channel. */
export async function broadcastOwnMemberProfile(
  host: GroupSenderKeyHost,
  groupId: string,
): Promise<boolean> {
  const pt = await buildOwnMemberProfilePlaintext(host, groupId);
  if (!pt) return false;
  try {
    await encryptAndSendGroupPlaintext(host, groupId, pt);
    void broadcastOwnPeerDeliveryKey(host, groupId).catch(() => undefined);
    return true;
  } catch {
    return false;
  }
}
