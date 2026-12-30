import { devWarn } from "@/lib/ui/logger";
import type { SenderKeyState } from "@/lib/crypto/sender-keys";
import { serializeSenderKeyRequest } from "@/lib/session/group-control-payload";
import { shareLogDeviceRef } from "@/lib/session/sender-key-share-log";
import { shareGroupStateWithDevice } from "./state-sync";
import {
  buildDistributionPlaintext,
  ensureOwnSendingKey,
  hasOwnSendingKey,
  rotateOwnSenderKey,
} from "./own-keys";
import {
  isUnverifiedDevice,
  SK_AUTO_REQUEST_MIN_INTERVAL_MS,
  SK_CATCHUP_REQUEST_MIN_INTERVAL_MS,
  type DistributeFn,
  type GroupSenderKeyHost,
} from "./types";

async function recordShared(
  host: GroupSenderKeyHost,
  groupId: string,
  keyId: number,
  refs: string[],
): Promise<void> {
  const deps = host.getDeps();
  if (!deps.shareLog || refs.length === 0) return;
  await deps.shareLog.recordShared(deps.localDeviceId, groupId, keyId, refs).catch(() => undefined);
}

/**
 * Step 9: verified devices of a member; a member we must not send to right now (identity
 * changed / no verifiable list) gets nothing instead of aborting the whole fan-out.
 */
export async function memberDevicesOrNone(
  host: GroupSenderKeyHost,
  userId: string,
): Promise<{ deviceId: string }[]> {
  try {
    return await host.getDeps().listMemberDevices(userId);
  } catch (e) {
    if (__DEV__) {
      devWarn(
        "[GroupSenderKeys] member devices unavailable",
        userId,
        e instanceof Error ? e.message : e,
      );
    }
    return [];
  }
}

/** True when posted; false when the gate skipped this device. */
async function distributeUnlessUnverified(
  host: GroupSenderKeyHost,
  args: Parameters<DistributeFn>[0],
): Promise<boolean> {
  try {
    await host.getDeps().distribute(args);
    return true;
  } catch (e) {
    if (!isUnverifiedDevice(e)) throw e;
    return false;
  }
}

/**
 * Phase 3 round 2: false when `userId` must not get our sender key in this group (quarantined,
 * or an unreviewed unverified newcomer while "Don't send to groups with unverified new members"
 * is on). Our own other devices always may.
 */
export async function mayShareWith(
  host: GroupSenderKeyHost,
  groupId: string,
  userId: string,
): Promise<boolean> {
  const deps = host.getDeps();
  if (userId === deps.localUserId || !deps.shouldShareWith) return true;
  return deps.shouldShareWith(groupId, userId);
}

export async function distributeOwnKey(
  host: GroupSenderKeyHost,
  groupId: string,
  state?: SenderKeyState,
): Promise<void> {
  const boundDistribute = (g: string, s?: SenderKeyState) => distributeOwnKey(host, g, s);
  if (!state && !(await hasOwnSendingKey(host, groupId))) {
    // Creating the key already distributes it — don't send every member a duplicate.
    await rotateOwnSenderKey(host, groupId, boundDistribute);
    return;
  }
  const own = state ?? (await ensureOwnSendingKey(host, groupId, boundDistribute));
  const dist = await buildDistributionPlaintext(host, groupId, own);
  const members = await host.getDeps().groupStore.listMembers(groupId, true);
  const posted: string[] = [];
  try {
    for (const m of members) {
      // Strict setting: an unreviewed, unverified newcomer gets nothing (not logged → shared later).
      if (!(await mayShareWith(host, groupId, m.userId))) continue;
      const devices = await memberDevicesOrNone(host, m.userId);
      for (const d of devices) {
        const deps = host.getDeps();
        if (
          m.userId === deps.localUserId &&
          d.deviceId === deps.localDeviceId
        ) {
          continue;
        }
        const ok = await distributeUnlessUnverified(host, {
          recipientUserId: m.userId,
          recipientDeviceId: d.deviceId,
          plaintext: dist,
        });
        if (ok) {
          posted.push(shareLogDeviceRef(m.userId, d.deviceId));
          await shareGroupStateWithDevice(host, groupId, m.userId, d.deviceId);
        }
      }
    }
  } finally {
    await recordShared(host, groupId, own.keyId, posted);
  }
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
export async function catchUpMissing(
  host: GroupSenderKeyHost,
  groupId: string,
): Promise<{ shared: number; requested: number }> {
  const boundDistribute = (g: string, s?: SenderKeyState) => distributeOwnKey(host, g, s);
  const log = host.getDeps().shareLog;
  let shared = 0;
  let requested = 0;
  if (!log) {
    // No log (legacy wiring): previous behaviour, share with and ask every member device.
    await catchUpForLinkedDevice(host, groupId);
    return { shared, requested };
  }
  if (!(await hasOwnSendingKey(host, groupId))) {
    // Creating the key distributes it to every member device.
    await distributeOwnKey(host, groupId);
  } else {
    const own = await ensureOwnSendingKey(host, groupId, boundDistribute);
    const done = await log.sharedWith(host.getDeps().localDeviceId, groupId, own.keyId);
    const members = await host.getDeps().groupStore.listMembers(groupId, true);
    const posted: string[] = [];
    try {
      for (const m of members) {
        if (!(await mayShareWith(host, groupId, m.userId))) continue;
        for (const d of await memberDevicesOrNone(host, m.userId)) {
          const deps = host.getDeps();
          if (m.userId === deps.localUserId && d.deviceId === deps.localDeviceId) continue;
          const ref = shareLogDeviceRef(m.userId, d.deviceId);
          if (done.has(ref)) continue;
          const ok = await distributeUnlessUnverified(host, {
            recipientUserId: m.userId,
            recipientDeviceId: d.deviceId,
            plaintext: await buildDistributionPlaintext(host, groupId, own),
          });
          if (ok) {
            posted.push(ref);
            shared++;
            await shareGroupStateWithDevice(host, groupId, m.userId, d.deviceId);
          }
        }
      }
    } finally {
      await recordShared(host, groupId, own.keyId, posted);
    }
  }

  const askedAt = await log.requestedAt(host.getDeps().localDeviceId, groupId);
  const now = host.clock();
  for (const m of await host.getDeps().groupStore.listMembers(groupId, true)) {
    for (const d of await memberDevicesOrNone(host, m.userId)) {
      const deps = host.getDeps();
      if (m.userId === deps.localUserId && d.deviceId === deps.localDeviceId) continue;
      if (await deps.store.get(groupId, m.userId, d.deviceId)) continue;
      const last = askedAt.get(shareLogDeviceRef(m.userId, d.deviceId));
      if (last !== undefined && now - last < SK_CATCHUP_REQUEST_MIN_INTERVAL_MS) continue;
      try {
        await requestSenderKeyFrom(host, groupId, m.userId, d.deviceId);
        requested++;
      } catch (e) {
        if (!isUnverifiedDevice(e)) throw e;
      }
    }
  }
  return { shared, requested };
}

/** Share current own key with every device of one (newly added) member. */
export async function shareOwnKeyWithUser(
  host: GroupSenderKeyHost,
  groupId: string,
  userId: string,
): Promise<void> {
  if (!(await mayShareWith(host, groupId, userId))) return;
  const devices = await memberDevicesOrNone(host, userId);
  for (const d of devices) {
    try {
      await shareOwnKeyWithDevice(host, groupId, userId, d.deviceId);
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
export async function shareOwnKeysWithReleasedDevices(
  host: GroupSenderKeyHost,
  userId: string,
  deviceIds: string[],
): Promise<number> {
  let n = 0;
  for (const groupId of await host.getDeps().groupStore.listActiveGroupIdsForMember(userId)) {
    if (!(await hasOwnSendingKey(host, groupId))) continue;
    for (const deviceId of deviceIds) {
      try {
        // Only devices that actually got the key count (strict / quarantine / key-check gates skip).
        if (await shareOwnKeyWithDevice(host, groupId, userId, deviceId)) n++;
      } catch (e) {
        if (!isUnverifiedDevice(e)) throw e;
      }
    }
  }
  return n;
}

/** Share current own key to one device (catch-up / request response). True when it was sent. */
export async function shareOwnKeyWithDevice(
  host: GroupSenderKeyHost,
  groupId: string,
  recipientUserId: string,
  recipientDeviceId: string,
): Promise<boolean> {
  const deps = host.getDeps();
  if (
    recipientUserId === deps.localUserId &&
    recipientDeviceId === deps.localDeviceId
  ) {
    return false;
  }
  if (!(await mayShareWith(host, groupId, recipientUserId))) return false;
  const boundDistribute = (g: string, s?: SenderKeyState) => distributeOwnKey(host, g, s);
  const own = await ensureOwnSendingKey(host, groupId, boundDistribute);
  const dist = await buildDistributionPlaintext(host, groupId, own);
  await host.getDeps().distribute({
    recipientUserId,
    recipientDeviceId,
    plaintext: dist,
  });
  await recordShared(host, groupId, own.keyId, [shareLogDeviceRef(recipientUserId, recipientDeviceId)]);
  await shareGroupStateWithDevice(host, groupId, recipientUserId, recipientDeviceId);
  return true;
}

/** Decrypt-path request: at most one per (group, sender device) every SK_AUTO_REQUEST_MIN_INTERVAL_MS. */
export function autoRequestSenderKey(
  host: GroupSenderKeyHost,
  groupId: string,
  senderUserId: string,
  senderDeviceId: string,
): void {
  const key = `${groupId}|${senderUserId}|${senderDeviceId}`;
  const now = host.clock();
  const last = host.lastAutoRequestAt.get(key);
  if (last !== undefined && now - last < SK_AUTO_REQUEST_MIN_INTERVAL_MS) return;
  host.lastAutoRequestAt.set(key, now);
  void requestSenderKeyFrom(host, groupId, senderUserId, senderDeviceId).catch(() => undefined);
}

export async function requestSenderKeyFrom(
  host: GroupSenderKeyHost,
  groupId: string,
  senderUserId: string,
  senderDeviceId: string,
): Promise<void> {
  const deps = host.getDeps();
  const plaintext = serializeSenderKeyRequest({
    groupId,
    requesterUserId: deps.localUserId,
    requesterDeviceId: deps.localDeviceId,
  });
  await deps.distribute({
    recipientUserId: senderUserId,
    recipientDeviceId: senderDeviceId,
    plaintext,
  });
  await deps.shareLog
    ?.recordRequested(
      deps.localDeviceId,
      groupId,
      [shareLogDeviceRef(senderUserId, senderDeviceId)],
      host.clock(),
    )
    .catch(() => undefined);
}

/** New linked device: ensure own key exists and request others' keys. */
export async function catchUpForLinkedDevice(
  host: GroupSenderKeyHost,
  groupId: string,
): Promise<void> {
  await distributeOwnKey(host, groupId);
  await requestCatchUp(host, groupId);
}

/** Ask every other active member device for its current sender key. */
export async function requestCatchUp(
  host: GroupSenderKeyHost,
  groupId: string,
): Promise<void> {
  const members = await host.getDeps().groupStore.listMembers(groupId, true);
  for (const m of members) {
    const devices = await memberDevicesOrNone(host, m.userId);
    for (const d of devices) {
      const deps = host.getDeps();
      if (m.userId === deps.localUserId && d.deviceId === deps.localDeviceId) {
        continue;
      }
      try {
        await requestSenderKeyFrom(host, groupId, m.userId, d.deviceId);
      } catch (e) {
        if (!isUnverifiedDevice(e)) throw e;
      }
    }
  }
}
