import { bytesToBase64 } from "@/lib/crypto/encoding";
import { randomUUID } from "@/lib/crypto/random-id";
import {
  createSendingSenderKeyState,
  serializeDistribution,
  toDistribution,
  type SenderKeyState,
} from "@/lib/crypto/sender-keys";
import { membershipHash } from "@/lib/identity/group-membership";
import {
  stableKeyIdFromUuid,
  type GroupSenderKeyHost,
  type LibSignalDistributionWireV3,
} from "./types";

export type DistributeOwnKeyCallback = (
  groupId: string,
  state?: SenderKeyState,
) => Promise<void>;

export async function ensureOwnSendingKey(
  host: GroupSenderKeyHost,
  groupId: string,
  distributeOwnKey: DistributeOwnKeyCallback,
): Promise<SenderKeyState> {
  const deps = host.getDeps();
  const existing = await deps.store.getOwn(
    groupId,
    deps.localUserId,
    deps.localDeviceId,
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
  return rotateOwnSenderKey(host, groupId, distributeOwnKey);
}

export async function hasOwnSendingKey(
  host: GroupSenderKeyHost,
  groupId: string,
): Promise<boolean> {
  const deps = host.getDeps();
  const existing = await deps.store.getOwn(
    groupId,
    deps.localUserId,
    deps.localDeviceId,
  );
  return !!existing?.signingPrivateKey;
}

export async function ensureOwnLibSignalDistributionId(
  host: GroupSenderKeyHost,
  groupId: string,
  forceRotate = false,
): Promise<string> {
  const ls = host.getDeps().libSignal!;
  if (!forceRotate) {
    const existing = await ls.stores.senderKeyBackend.getGroupDistributionId(groupId);
    if (existing) return existing;
  }
  const fresh = randomUUID();
  await ls.stores.senderKeyBackend.setGroupDistributionId(groupId, fresh);
  return fresh;
}

export async function buildDistributionPlaintext(
  host: GroupSenderKeyHost,
  groupId: string,
  own: SenderKeyState,
): Promise<string> {
  const deps = host.getDeps();
  const ls = deps.libSignal;
  if (ls) {
    const distributionId = await ensureOwnLibSignalDistributionId(host, groupId, false);
    const distBytes = await ls.provider.createSenderKeyDistributionMessage(
      ls.stores,
      { name: deps.localDeviceId, deviceId: 1 },
      distributionId,
    );
    const wire: LibSignalDistributionWireV3 = {
      v: 3,
      t: "sender_key_distribution",
      groupId,
      senderUserId: deps.localUserId,
      senderDeviceId: deps.localDeviceId,
      distributionId,
      distributionMessageBase64: bytesToBase64(distBytes),
    };
    return JSON.stringify(wire);
  }
  return serializeDistribution(
    toDistribution(
      groupId,
      deps.localUserId,
      deps.localDeviceId,
      own,
    ),
  );
}

export async function persistOwn(
  host: GroupSenderKeyHost,
  groupId: string,
  state: SenderKeyState,
): Promise<void> {
  const deps = host.getDeps();
  await deps.store.upsert({
    groupId,
    senderUserId: deps.localUserId,
    senderDeviceId: deps.localDeviceId,
    keyId: state.keyId,
    iteration: state.iteration,
    chainKey: state.chainKey,
    signingPublicKey: state.signingPublicKey,
    signingPrivateKey: state.signingPrivateKey,
    isOwn: true,
    updatedAt: host.clock(),
  });
}

/** Rotate own key (on member remove/leave) and redistribute to current members. */
export async function rotateOwnSenderKey(
  host: GroupSenderKeyHost,
  groupId: string,
  distributeOwnKey: DistributeOwnKeyCallback,
): Promise<SenderKeyState> {
  const deps = host.getDeps();
  await deps.store.deleteOwn(
    groupId,
    deps.localUserId,
    deps.localDeviceId,
  );
  if (host.getDeps().libSignal) {
    const distributionId = await ensureOwnLibSignalDistributionId(host, groupId, true);
    const currentDeps = host.getDeps();
    await currentDeps.libSignal!.provider.createSenderKeyDistributionMessage(
      currentDeps.libSignal!.stores,
      { name: currentDeps.localDeviceId, deviceId: 1 },
      distributionId,
    );
    const state: SenderKeyState = {
      keyId: stableKeyIdFromUuid(distributionId),
      iteration: 0,
      chainKey: new Uint8Array(32),
      signingPublicKey: new Uint8Array(32),
      signingPrivateKey: new Uint8Array(32),
    };
    await persistOwn(host, groupId, state);
    await distributeOwnKey(groupId, state);
    return state;
  }
  const state = await createSendingSenderKeyState();
  await persistOwn(host, groupId, state);
  await distributeOwnKey(groupId, state);
  return state;
}

/**
 * Round-6 decision 2: when an account (a contact or ourselves) loses a device or a device's
 * identity key changes, our sender key in every group we share with it is replaced, so the
 * removed / re-keyed device cannot read what we send next. Returns the groups rotated.
 */
export async function rotateForAccountChange(
  host: GroupSenderKeyHost,
  userId: string,
  distributeOwnKey: DistributeOwnKeyCallback,
): Promise<string[]> {
  const deps = host.getDeps();
  if (!deps.localUserId || !deps.localDeviceId) return [];
  const groupIds =
    userId === deps.localUserId
      ? (await deps.groupStore.listGroups()).map((g) => g.id)
      : await deps.groupStore.listActiveGroupIdsForMember(userId);
  const rotated: string[] = [];
  for (const groupId of groupIds) {
    const currentDeps = host.getDeps();
    const stillIn = (await currentDeps.groupStore.listMembers(groupId, true)).some(
      (m) => m.userId === currentDeps.localUserId,
    );
    if (!stillIn || !(await hasOwnSendingKey(host, groupId))) continue;
    try {
      await rotateOwnSenderKey(host, groupId, distributeOwnKey);
      rotated.push(groupId);
    } catch {
      // Next send creates a fresh key if this one failed half way.
    }
  }
  return rotated;
}

/** This phone's verified membership head for the group (newest stored signed statement). */
export async function membershipHead(
  host: GroupSenderKeyHost,
  groupId: string,
): Promise<{ epoch: number; hash: Uint8Array } | null> {
  const deps = host.getDeps();
  const g = await deps.groupStore.getGroup(groupId);
  const epoch = g?.membershipEpoch ?? 0;
  if (!g?.membershipConfirmed || epoch < 1 || !deps.groupStore.listMembershipOps) return null;
  const cached = host.headCache.get(groupId);
  if (cached?.epoch === epoch) return cached;
  const last = (await deps.groupStore.listMembershipOps(groupId)).find((o) => o.epoch === epoch);
  if (!last) return null;
  const head = { epoch, hash: membershipHash(last.body) };
  host.headCache.set(groupId, head);
  return head;
}
