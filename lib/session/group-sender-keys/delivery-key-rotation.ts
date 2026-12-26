/**
 * SEC-89: Automatic group delivery-access-key rotation on member removal/leave.
 *
 * - Deterministic admin election: lowest userId among verified active admins.
 * - Fallback: if the elected admin has been offline >= fallbackAfterMs (default 5 min),
 *   the next active admin in sorted order takes over. Non-elected admins also schedule a
 *   fallback timer so rotation still completes if the primary disappears silently.
 * - Dedupe: concurrent rotations for the same (groupId, epoch) collapse into one promise.
 * - Conflict resolution: newest updatedAt wins strictly (wire.updatedAt <= prev is rejected).
 * - Distribution: fresh 16-byte key is sent E2EE over existing 1:1 Signal sessions to
 *   remaining active non-quarantined members only — never to removed members.
 * - Server enforcement: home server clears old DeliveryAccessKeyHash on removal/leave and
 *   accepts updates from active admins only (SEC-76), then propagates via signed S2S sync.
 */
import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import {
  DELIVERY_ACCESS_KEY_BYTES,
  generateDeliveryAccessKey,
} from "@/lib/crypto/sealed-sender";
import {
  parseGroupDeliveryKey,
  serializeGroupDeliveryKey,
  type GroupDeliveryKeyWire,
} from "@/lib/session/group-state-payload";
import {
  isVerifiedActiveAdmin,
  resolveActiveMemberState,
} from "./state-sync";
import {
  isUnverifiedDevice,
  type ControlPlaintextContext,
  GroupSenderKeyHost,
  SenderKeyRejectReason,
} from "./types";

export const DEFAULT_ADMIN_ROTATION_FALLBACK_MS = 5 * 60 * 1000;
export const GROUP_KEY_WAIT_GRACE_MS = 2 * 60 * 1000;
export const GROUP_KEY_WAIT_UI_BOUND_MS = DEFAULT_ADMIN_ROTATION_FALLBACK_MS + GROUP_KEY_WAIT_GRACE_MS;

/** SEC-89: thrown when a group message cannot be sent sealed while awaiting a rotated delivery key. */
export class GroupDeliveryKeyPendingError extends Error {
  readonly code = "WAITING_FOR_GROUP_KEY";
  constructor(readonly groupId: string, readonly clearedAt: number) {
    super("Waiting for a new group delivery key before sending sealed.");
    this.name = "GroupDeliveryKeyPendingError";
  }
}

export type AdminElectionOptions = {
  /** Optional map of userId -> last seen epoch ms. Admins offline >= fallbackAfterMs are skipped. */
  lastSeenAtByUserId?: ReadonlyMap<string, number>;
  nowMs?: number;
  fallbackAfterMs?: number;
};

/**
 * Deterministic election of the group delivery-key rotator among active admins.
 * Picks the lowest userId (case-insensitive) that is not known to be offline >= fallbackAfterMs.
 * If all active admins are offline or lastSeenAtByUserId is absent, falls back to the lowest userId.
 */
export function electGroupKeyRotator(
  activeAdminIds: readonly string[],
  opts: AdminElectionOptions = {},
): string | null {
  const unique = [...new Set(activeAdminIds.filter((id) => typeof id === "string" && id.trim().length > 0))];
  if (unique.length === 0) return null;
  unique.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));

  const lastSeen = opts.lastSeenAtByUserId;
  if (!lastSeen || lastSeen.size === 0) return unique[0];

  const nowMs = opts.nowMs ?? Date.now();
  const fallbackAfterMs = opts.fallbackAfterMs ?? DEFAULT_ADMIN_ROTATION_FALLBACK_MS;

  for (const adminId of unique) {
    const seen = lastSeen.get(adminId);
    if (seen === undefined || nowMs - seen < fallbackAfterMs) {
      return adminId;
    }
  }
  return unique[0];
}

export type DeliveryKeyRotationOutcome = {
  status: "rotated" | "deduped" | "not_admin" | "not_elected" | "no_sealed_sender" | "skipped";
  keyBase64?: string;
  updatedAt?: number;
  distributedToUsers?: string[];
  excludedUserIds?: string[];
};

export type RotateDeliveryKeyOptions = AdminElectionOptions & {
  forceTakeover?: boolean;
  /** Disable fallback timer scheduling (useful in deterministic unit tests). */
  scheduleFallback?: boolean;
  /** Injectable key generator for deterministic tests. */
  generateKey?: () => Uint8Array;
};

export class GroupDeliveryKeyRotationCoordinator {
  private readonly inFlight = new Map<string, Promise<DeliveryKeyRotationOutcome>>();
  private readonly lastRotatedEpoch = new Map<string, number>();
  private readonly lastUpdatedAt = new Map<string, number>();
  private readonly pendingFallbackTimers = new Map<string, ReturnType<typeof setTimeout>>();

  getLastUpdatedAt(groupId: string): number {
    return this.lastUpdatedAt.get(groupId) ?? 0;
  }

  recordUpdatedAt(groupId: string, updatedAt: number): void {
    const prev = this.lastUpdatedAt.get(groupId) ?? 0;
    if (updatedAt > prev) this.lastUpdatedAt.set(groupId, updatedAt);
  }

  clearFallbackTimer(groupId: string): void {
    const t = this.pendingFallbackTimers.get(groupId);
    if (t !== undefined) {
      clearTimeout(t);
      this.pendingFallbackTimers.delete(groupId);
    }
  }

  getInFlight(dedupeKey: string): Promise<DeliveryKeyRotationOutcome> | undefined {
    return this.inFlight.get(dedupeKey);
  }

  setInFlight(dedupeKey: string, promise: Promise<DeliveryKeyRotationOutcome>): void {
    this.inFlight.set(dedupeKey, promise);
    void promise.finally(() => {
      if (this.inFlight.get(dedupeKey) === promise) this.inFlight.delete(dedupeKey);
    });
  }

  getLastRotatedEpoch(groupId: string): number {
    return this.lastRotatedEpoch.get(groupId) ?? -1;
  }

  markRotatedEpoch(groupId: string, epoch: number): void {
    if (epoch > this.getLastRotatedEpoch(groupId)) {
      this.lastRotatedEpoch.set(groupId, epoch);
    }
  }

  setFallbackTimer(groupId: string, timer: ReturnType<typeof setTimeout>): void {
    this.clearFallbackTimer(groupId);
    this.pendingFallbackTimers.set(groupId, timer);
  }

  reset(): void {
    for (const t of this.pendingFallbackTimers.values()) clearTimeout(t);
    this.pendingFallbackTimers.clear();
    this.inFlight.clear();
    this.lastRotatedEpoch.clear();
    this.lastUpdatedAt.clear();
  }
}

const coordinators = new WeakMap<GroupSenderKeyHost, GroupDeliveryKeyRotationCoordinator>();

export function getRotationCoordinator(host: GroupSenderKeyHost): GroupDeliveryKeyRotationCoordinator {
  let c = coordinators.get(host);
  if (!c) {
    c = new GroupDeliveryKeyRotationCoordinator();
    coordinators.set(host, c);
  }
  return c;
}

async function listVerifiedActiveAdmins(
  host: GroupSenderKeyHost,
  groupId: string,
): Promise<string[]> {
  const deps = host.getDeps();
  const members = await deps.groupStore.listMembers(groupId, true);
  const admins: string[] = [];
  for (const m of members) {
    if (m.role !== "admin" || m.authState === "quarantine") continue;
    if (await isVerifiedActiveAdmin(host, groupId, m.userId)) {
      admins.push(m.userId);
    }
  }
  return admins;
}

/**
 * Handle an incoming E2EE `group_delivery_key` payload.
 * Enforces active verified admin sender, active self (removed members reject), and strict updatedAt monotonicity.
 */
export async function handleIncomingGroupDeliveryKey(
  host: GroupSenderKeyHost,
  wire: GroupDeliveryKeyWire,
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

  // Removed/departed members MUST never accept a rotated delivery key.
  const selfState = await resolveActiveMemberState(host, wire.groupId, deps.localUserId);
  if (!selfState.active) return { accepted: false, reason: "self_not_member" };

  const isAdmin = await isVerifiedActiveAdmin(host, wire.groupId, ctx.senderUserId);
  if (!isAdmin) return { accepted: false, reason: "not_admin" };

  const coord = getRotationCoordinator(host);
  const sealed = host.getSealedSender();
  const storedUpdatedAt = sealed ? await sealed.getGroupDeliveryKeyUpdatedAt(wire.groupId) : 0;
  const prevAt = Math.max(coord.getLastUpdatedAt(wire.groupId), storedUpdatedAt);
  if (wire.updatedAt <= prevAt) {
    return { accepted: false, reason: "stale_update" };
  }

  coord.recordUpdatedAt(wire.groupId, wire.updatedAt);
  coord.clearFallbackTimer(wire.groupId);
  if (sealed) {
    await sealed.rememberGroupDeliveryKey(wire.groupId, wire.keyBase64, wire.updatedAt);
    deps.onDeliveryKeyAvailable?.(wire.groupId);
  }
  return { accepted: true };
}

/**
 * Triggered when a remove or leave op lands on the client.
 * Clears the old local delivery key immediately (falling back to non-sealed until a rotated key
 * arrives or is published), elects an active admin, dedupes concurrent rotations, updates the
 * home server hash (admin-only, SEC-76), and distributes the new 16-byte key E2EE to remaining
 * active members only (never to removed members).
 */
export async function rotateGroupDeliveryKeyOnRemoval(
  host: GroupSenderKeyHost,
  groupId: string,
  removedUserIds: readonly string[],
  epoch?: number,
  opts: RotateDeliveryKeyOptions = {},
): Promise<DeliveryKeyRotationOutcome> {
  const deps = host.getDeps();
  const sealed = host.getSealedSender();
  const coord = getRotationCoordinator(host);

  // Dedupe BEFORE the first await so concurrent removal/leave signals collapse into one rotation.
  const dedupeKey = epoch !== undefined && epoch > 0 ? `${groupId}:${epoch}` : `${groupId}:latest`;
  const existing = coord.getInFlight(dedupeKey);
  if (existing) {
    await existing;
    return { status: "deduped" };
  }
  if (epoch !== undefined && epoch > 0 && coord.getLastRotatedEpoch(groupId) >= epoch) {
    if (sealed) await sealed.clearGroupDeliveryKey(groupId);
    return { status: "deduped" };
  }

  const run = (async (): Promise<DeliveryKeyRotationOutcome> => {
    // Immediately drop the old local key so we stop sending the rejected key before rotation finishes.
    if (sealed) {
      await sealed.clearGroupDeliveryKey(groupId);
    }

    if (!sealed) return { status: "no_sealed_sender" };
    if (!deps.localUserId) return { status: "skipped" };

    const isAdmin = await isVerifiedActiveAdmin(host, groupId, deps.localUserId);
    if (!isAdmin) return { status: "not_admin" };

    const activeAdmins = await listVerifiedActiveAdmins(host, groupId);
    const nowMs = opts.nowMs ?? host.clock();
    const elected = electGroupKeyRotator(activeAdmins, {
      lastSeenAtByUserId: opts.lastSeenAtByUserId,
      nowMs,
      fallbackAfterMs: opts.fallbackAfterMs,
    });

    if (!opts.forceTakeover && elected && elected !== deps.localUserId) {
      // Non-elected active admin schedules a fallback takeover if no newer key arrives in time.
      if (opts.scheduleFallback !== false) {
        const delay = opts.fallbackAfterMs ?? DEFAULT_ADMIN_ROTATION_FALLBACK_MS;
        const timer = setTimeout(() => {
          void rotateGroupDeliveryKeyOnRemoval(host, groupId, removedUserIds, epoch, {
            ...opts,
            forceTakeover: true,
            scheduleFallback: false,
          }).catch(() => undefined);
        }, delay);
        if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
          timer.unref();
        }
        coord.setFallbackTimer(groupId, timer);
      }
      return { status: "not_elected" };
    }
    const keyBytes = (opts.generateKey ?? generateDeliveryAccessKey)();
    if (keyBytes.length !== DELIVERY_ACCESS_KEY_BYTES) {
      throw new Error("Generated delivery access key must be 16 bytes");
    }
    const keyBase64 = bytesToBase64(keyBytes);
    const storedAt = await sealed.getGroupDeliveryKeyUpdatedAt(groupId);
    const updatedAt = Math.max(host.clock(), coord.getLastUpdatedAt(groupId) + 1, storedAt + 1);

    // Update home server hash (SEC-76 admin-only; home server propagates via signed S2S sync) + local store.
    await sealed.setAndPublishGroupDeliveryKey(groupId, keyBase64, updatedAt);
    coord.recordUpdatedAt(groupId, updatedAt);
    deps.onDeliveryKeyAvailable?.(groupId);
    coord.clearFallbackTimer(groupId);
    if (epoch !== undefined && epoch > 0) coord.markRotatedEpoch(groupId, epoch);

    const excluded = new Set(removedUserIds);
    const activeMembers = await deps.groupStore.listMembers(groupId, true);
    const wire = serializeGroupDeliveryKey({ groupId, keyBase64, updatedAt });
    const distributedToUsers: string[] = [];

    for (const member of activeMembers) {
      if (member.userId === deps.localUserId) continue;
      if (excluded.has(member.userId)) continue;
      if (member.authState === "quarantine") continue;

      const devices = await deps.listMemberDevices(member.userId).catch(() => []);
      let sentAny = false;
      for (const dev of devices) {
        try {
          await deps.distribute({
            recipientUserId: member.userId,
            recipientDeviceId: dev.deviceId,
            plaintext: wire,
          });
          sentAny = true;
        } catch (e) {
          if (!isUnverifiedDevice(e)) {
            // Non-fatal: remaining members / next catch-up retry will deliver.
          }
        }
      }
      if (sentAny) distributedToUsers.push(member.userId);
    }

    return {
      status: "rotated",
      keyBase64,
      updatedAt,
      distributedToUsers,
      excludedUserIds: [...excluded],
    };
  })();

  coord.setInFlight(dedupeKey, run);
  return run;
}

/** Build the current admin group_delivery_key payload for onboarding a newly added active member device. */
export async function buildGroupDeliveryKeyPlaintext(
  host: GroupSenderKeyHost,
  groupId: string,
): Promise<string | null> {
  const deps = host.getDeps();
  const sealed = host.getSealedSender();
  if (!deps.localUserId || !sealed) return null;
  if (!(await isVerifiedActiveAdmin(host, groupId, deps.localUserId))) return null;
  const keyBase64 = await sealed.getGroupDeliveryKey(groupId);
  if (!keyBase64) return null;
  try {
    if (base64ToBytes(keyBase64).length !== DELIVERY_ACCESS_KEY_BYTES) return null;
  } catch {
    return null;
  }
  const coord = getRotationCoordinator(host);
  const storedAt = await sealed.getGroupDeliveryKeyUpdatedAt(groupId);
  const updatedAt = Math.max(coord.getLastUpdatedAt(groupId), storedAt, 1);
  return serializeGroupDeliveryKey({ groupId, keyBase64, updatedAt });
}

export { parseGroupDeliveryKey };
