/**
 * Builds and signs group membership statements with this device's DSK.
 * Every change is signed against the chain this phone VERIFIED (group_membership_ops), never the
 * server's member list: callers sync the group first, then sign on top of the local chain.
 */
import type { GroupsApi } from "@/lib/api/groups-api";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import {
  applyMembershipOp,
  encodeMembershipBody,
  encodeSignedMembership,
  GroupMembershipError,
  membershipHash,
  membershipSigMessage,
  pickSuccessor,
  replayMembership,
  type ChainState,
  type GroupRole,
  type MembershipBody,
  type StoredMembershipOp,
} from "@/lib/identity/group-membership";
import type { IDeviceListStore } from "@/lib/identity/device-list-store";
import type { HardwareKeys } from "@/lib/identity/hardware-keys";
import type { OwnIdentity } from "@/lib/identity/own-identity-store";

export type MembershipSignerDeps = {
  own: OwnIdentity;
  hardwareKeys: HardwareKeys;
  deviceListStore: IDeviceListStore;
  /** Fetches and pins `userId`'s device list, then returns that list's master identity key. */
  mikOf(userId: string): Promise<Uint8Array>;
  /** The statements this phone verified for the group, oldest first. */
  localOps(groupId: string): Promise<StoredMembershipOp[]>;
  /** Safety number verified (preferred as last-admin successor). */
  isVerified?(userId: string): Promise<boolean>;
};

export class MembershipSignError extends Error {
  constructor(readonly code: "NO_CHAIN" | "NOT_ADMIN" | "NO_IDENTITY", message: string) {
    super(message);
    this.name = "MembershipSignError";
  }
}

async function ownVersion(deps: MembershipSignerDeps): Promise<number> {
  let row = await deps.deviceListStore.latest(deps.own.userId);
  if (!row) {
    await deps.mikOf(deps.own.userId).catch(() => undefined);
    row = await deps.deviceListStore.latest(deps.own.userId);
  }
  if (!row) throw new MembershipSignError("NO_IDENTITY", "This phone has no signed device list yet");
  return row.signed.list.version;
}

async function signBody(deps: MembershipSignerDeps, op: MembershipBody): Promise<{ body: Uint8Array; wire: string }> {
  const body = encodeMembershipBody(op);
  const sig = await deps.hardwareKeys.sign(deps.own.dskAlias, membershipSigMessage(body));
  return { body, wire: bytesToBase64(encodeSignedMembership(body, sig)) };
}

async function localChain(deps: MembershipSignerDeps, groupId: string): Promise<ChainState> {
  const ops = await deps.localOps(groupId);
  if (ops.length === 0) {
    throw new MembershipSignError("NO_CHAIN", "This group's members are not confirmed yet. An admin has to confirm them first.");
  }
  return replayMembership(ops.map((o) => o.body));
}

function base(deps: MembershipSignerDeps, groupId: string, state: ChainState, version: number) {
  return {
    groupId,
    epoch: state.epoch + 1,
    prevHash: state.lastHash,
    signerUserId: deps.own.userId,
    signerDeviceId: deps.own.deviceId,
    signerListVersion: version,
  };
}

export async function signGenesis(
  deps: MembershipSignerDeps,
  groupId: string,
  members: { userId: string; role: GroupRole }[],
): Promise<string> {
  const pins = [];
  for (const m of members) pins.push({ userId: m.userId, role: m.role, mik: await deps.mikOf(m.userId) });
  const { wire } = await signBody(deps, {
    groupId,
    epoch: 1,
    prevHash: new Uint8Array(32),
    op: "genesis",
    signerUserId: deps.own.userId,
    signerDeviceId: deps.own.deviceId,
    signerListVersion: await ownVersion(deps),
    members: pins,
  });
  return wire;
}

/**
 * One statement per new member, each chained on the previous one (epoch N+1 names the hash of the
 * statement just signed), so a multi-add posts as one valid sequence.
 */
export async function signAdds(deps: MembershipSignerDeps, groupId: string, subjectUserIds: string[]): Promise<string[]> {
  let state = await localChain(deps, groupId);
  const version = await ownVersion(deps);
  const out: string[] = [];
  for (const subjectUserId of subjectUserIds) {
    const former = state.members.find((m) => m.userId === subjectUserId);
    const op: MembershipBody = {
      ...base(deps, groupId, state, version),
      op: former && !former.active ? "rejoin" : "add",
      subjectUserId,
      subjectMik: await deps.mikOf(subjectUserId),
    };
    const { body, wire } = await signBody(deps, op);
    try {
      state = applyMembershipOp(state, op, body);
    } catch (e) {
      if (e instanceof GroupMembershipError && e.code === "FORBIDDEN") {
        throw new MembershipSignError("NOT_ADMIN", "Only an admin can add members");
      }
      throw e;
    }
    out.push(wire);
  }
  return out;
}

export async function signAdd(deps: MembershipSignerDeps, groupId: string, subjectUserId: string): Promise<string> {
  return (await signAdds(deps, groupId, [subjectUserId]))[0]!;
}

export async function signRemove(deps: MembershipSignerDeps, groupId: string, subjectUserId: string): Promise<string> {
  const state = await localChain(deps, groupId);
  const { wire } = await signBody(deps, {
    ...base(deps, groupId, state, await ownVersion(deps)),
    op: "remove",
    subjectUserId,
  });
  return wire;
}

/**
 * Leave. The last admin names a successor (the same rule the chain enforces): the oldest other
 * member, preferring ones whose safety number this phone verified. Nobody left → no successor.
 */
export async function signLeave(deps: MembershipSignerDeps, groupId: string): Promise<{ wire: string; successorUserId: string | null }> {
  const state = await localChain(deps, groupId);
  const verified = new Set<string>();
  if (deps.isVerified) {
    for (const m of state.members) {
      if (m.active && m.userId !== deps.own.userId && (await deps.isVerified(m.userId).catch(() => false))) verified.add(m.userId);
    }
  }
  const successorUserId = pickSuccessor(state, deps.own.userId, (id) => verified.has(id));
  const { wire } = await signBody(deps, {
    ...base(deps, groupId, state, await ownVersion(deps)),
    op: "leave",
    subjectUserId: deps.own.userId,
    successorUserId,
  });
  return { wire, successorUserId };
}

/** The local chain hash after the given statements (tests and callers that chain by hand). */
export function chainHashOf(ops: StoredMembershipOp[]): Uint8Array {
  const last = [...ops].sort((a, b) => a.epoch - b.epoch).at(-1);
  return last ? membershipHash(last.body) : new Uint8Array(32);
}

/**
 * Wraps a GroupsApi so create / add / remove / leave are always signed. Before signing a change it
 * syncs the group, so the statement extends the chain this phone just verified.
 */
export function installMembershipSigning(
  groupsApi: GroupsApi,
  opts: {
    signer: () => Promise<MembershipSignerDeps>;
    syncGroup: (groupId: string) => Promise<unknown>;
    newGroupId: () => string;
  },
): void {
  const rawCreate = groupsApi.create.bind(groupsApi);
  groupsApi.create = async (body) => {
    if (body.signedMembershipBase64) return rawCreate(body);
    const deps = await opts.signer();
    const members = [
      { userId: deps.own.userId, role: "admin" as const },
      ...[...new Set(body.memberUserIds)]
        .filter((id) => id !== deps.own.userId)
        .map((userId) => ({ userId, role: "member" as const })),
    ];
    return rawCreate({ ...body, signedMembershipBase64: await signGenesis(deps, opts.newGroupId(), members) });
  };
  const rawAdd = groupsApi.addMembers.bind(groupsApi);
  groupsApi.addMembers = async (groupId, userIds, signed) => {
    if (signed && signed.length === userIds.length) return rawAdd(groupId, userIds, signed);
    await opts.syncGroup(groupId);
    const ids = [...new Set(userIds)];
    return rawAdd(groupId, ids, await signAdds(await opts.signer(), groupId, ids));
  };
  const rawRemove = groupsApi.removeMember.bind(groupsApi);
  groupsApi.removeMember = async (groupId, userId, signed) => {
    if (signed) return rawRemove(groupId, userId, signed);
    await opts.syncGroup(groupId);
    return rawRemove(groupId, userId, await signRemove(await opts.signer(), groupId, userId));
  };
  const rawLeave = groupsApi.leave.bind(groupsApi);
  groupsApi.leave = async (groupId, signed) => {
    if (signed) return rawLeave(groupId, signed);
    await opts.syncGroup(groupId);
    return rawLeave(groupId, (await signLeave(await opts.signer(), groupId)).wire);
  };
}
