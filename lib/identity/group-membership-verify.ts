/**
 * Client-side check of the signed group membership chain (Phase 3 round 2).
 *
 * The server stores statements; it cannot be trusted to serve the right ones. Every statement this
 * phone has not verified before is checked here:
 *  - it decodes canonically and names this group,
 *  - epochs run 1, 2, 3… and each prevHash is the hash of the previous body,
 *  - the signature verifies with the signer device's DSK taken from the signer's VERIFIED device
 *    list (the version the statement names), and that device is active there,
 *  - for statements that extend a chain this phone already holds, the signer device must also be
 *    in the signer's latest verified list with the same DSK (a device removed since cannot sign),
 *  - the chain rules (admin-only add/remove/rejoin, self-signed leave, last-admin successor).
 * Statements already verified are compared byte for byte: a shorter chain is a rollback and a
 * different body at a known epoch is a fork. Any failure keeps the last verified state.
 */
import { base64ToBytes } from "@/lib/crypto/encoding";

import type { GroupMembershipOp } from "@/lib/api/groups-api";

import { bytesEqual } from "./bytes";
import {
  applyMembershipOp,
  decodeMembershipBody,
  emptyChain,
  encodeMembershipBody,
  membershipSigMessage,
  replayMembership,
  type ChainState,
  type StoredMembershipOp,
} from "./group-membership";
import { isActiveAt, verifyP256 } from "./signatures";
import type { IDeviceListStore } from "./device-list-store";

export type MembershipRejectReason =
  | "rollback"
  | "fork"
  | "bad_encoding"
  | "wrong_group"
  | "bad_chain"
  | "unknown_signer"
  | "bad_signature";

export type MembershipVerifyResult =
  | {
      ok: true;
      state: ChainState;
      appended: StoredMembershipOp[];
      /**
       * First sync only (nothing stored yet): recent statements (the last RECENT_SIGNER_CHECK) whose
       * signing device is no longer active, with the same key, in its owner's current verified
       * device list. They still verify against the version they cite; the caller flags them.
       */
      staleSigners: { epoch: number; userId: string; deviceId: string }[];
    }
  | { ok: false; state: ChainState; reason: MembershipRejectReason; epoch: number; detail: string };

/**
 * DSK public key of (userId, deviceId) from that user's verified device list version
 * `listVersion`, or null when the device is unknown or not active. With `requireCurrent` the device
 * must also be active, with the same DSK, in the latest verified list.
 */
export type SignerKeyLookup = (args: {
  userId: string;
  deviceId: string;
  listVersion: number;
  requireCurrent: boolean;
}) => Promise<Uint8Array | null>;

/** How many of the newest statements a first sync re-checks against the signers' current lists. */
export const RECENT_SIGNER_CHECK = 5;

export async function verifyMembershipChain(opts: {
  groupId: string;
  stored: StoredMembershipOp[];
  served: GroupMembershipOp[];
  signerKey: SignerKeyLookup;
}): Promise<MembershipVerifyResult> {
  const stored = [...opts.stored].sort((a, b) => a.epoch - b.epoch);
  let known: ChainState;
  try {
    known = replayMembership(stored.map((s) => s.body));
  } catch {
    known = emptyChain();
  }
  const fail = (reason: MembershipRejectReason, epoch: number, detail: string): MembershipVerifyResult => ({
    ok: false,
    state: known,
    reason,
    epoch,
    detail,
  });

  const served = [...opts.served].sort((a, b) => a.epoch - b.epoch);
  if (served.length < stored.length) {
    return fail("rollback", served.length + 1, `the server sent ${served.length} membership changes; this phone already verified ${stored.length}`);
  }
  const decoded: { body: Uint8Array; sig: Uint8Array; epoch: number }[] = [];
  for (let i = 0; i < served.length; i++) {
    const o = served[i]!;
    let body: Uint8Array;
    let sig: Uint8Array;
    try {
      body = base64ToBytes(o.bodyBase64);
      sig = base64ToBytes(o.signatureBase64);
    } catch {
      return fail("bad_encoding", o.epoch, "a membership change could not be read");
    }
    if (o.epoch !== i + 1) return fail("bad_chain", o.epoch, "membership changes are missing or out of order");
    decoded.push({ body, sig, epoch: o.epoch });
  }
  for (let i = 0; i < stored.length; i++) {
    if (!bytesEqual(decoded[i]!.body, stored[i]!.body)) {
      return fail("fork", i + 1, `membership change ${i + 1} differs from the one this phone verified`);
    }
  }

  let state = known;
  const appended: StoredMembershipOp[] = [];
  const extending = stored.length > 0;
  for (let i = stored.length; i < decoded.length; i++) {
    const { body, sig, epoch } = decoded[i]!;
    let op;
    try {
      op = decodeMembershipBody(body);
      if (!bytesEqual(encodeMembershipBody(op), body)) throw new Error("not canonical");
    } catch {
      return fail("bad_encoding", epoch, "a membership change is not in canonical form");
    }
    if (op.epoch !== epoch) return fail("bad_chain", epoch, "epoch mismatch");
    if (op.groupId !== opts.groupId) return fail("wrong_group", epoch, "a membership change names another group");
    if (sig.length !== 64) return fail("bad_signature", epoch, "bad signature length");
    const key = await opts.signerKey({
      userId: op.signerUserId,
      deviceId: op.signerDeviceId,
      listVersion: op.signerListVersion,
      requireCurrent: extending,
    });
    if (!key) return fail("unknown_signer", epoch, "the signing device is not an active device in the signer's verified device list");
    if (!verifyP256(key, membershipSigMessage(body), sig)) {
      return fail("bad_signature", epoch, "a membership signature does not verify");
    }
    try {
      state = applyMembershipOp(state, op, body);
    } catch (e) {
      return fail("bad_chain", epoch, e instanceof Error ? e.message : "chain rule violated");
    }
    appended.push({ epoch, body, signature: sig, signerUserId: op.signerUserId, signerDeviceId: op.signerDeviceId });
  }
  const staleSigners: { epoch: number; userId: string; deviceId: string }[] = [];
  if (!extending) {
    for (const a of appended.slice(-RECENT_SIGNER_CHECK)) {
      const op = decodeMembershipBody(a.body);
      const cur = await opts.signerKey({
        userId: op.signerUserId,
        deviceId: op.signerDeviceId,
        listVersion: op.signerListVersion,
        requireCurrent: true,
      });
      if (!cur) staleSigners.push({ epoch: a.epoch, userId: op.signerUserId, deviceId: op.signerDeviceId });
    }
  }
  return { ok: true, state, appended, staleSigners };
}

/**
 * SignerKeyLookup over the phone's verified device lists. `refresh` fetches and verifies the
 * latest lists of a user (PeerDirectory.verifiedDevices with force); it runs when the named version
 * is not stored yet, and always when the current list is required.
 */
export function deviceListSignerKey(d: {
  deviceListStore: Pick<IDeviceListStore, "chain">;
  refresh: (userId: string) => Promise<unknown>;
  now: () => number;
}): SignerKeyLookup {
  const refreshed = new Set<string>();
  return async ({ userId, deviceId, listVersion, requireCurrent }) => {
    let chain = await d.deviceListStore.chain(userId);
    const has = chain.some((c) => c.signed.list.version === listVersion);
    if ((!has || requireCurrent) && !refreshed.has(userId)) {
      refreshed.add(userId);
      try {
        await d.refresh(userId);
      } catch {
        // Offline: the stored verified lists are all we can use.
      }
      chain = await d.deviceListStore.chain(userId);
    }
    const now = d.now();
    const named = chain.find((c) => c.signed.list.version === listVersion);
    const dev = named?.signed.list.devices.find((x) => x.deviceId === deviceId);
    if (!dev || !isActiveAt(dev, now)) return null;
    if (requireCurrent) {
      const latest = chain[chain.length - 1];
      const cur = latest?.signed.list.devices.find((x) => x.deviceId === deviceId);
      if (!cur || !isActiveAt(cur, now) || !bytesEqual(cur.dskPublic, dev.dskPublic)) return null;
    }
    return dev.dskPublic;
  };
}
