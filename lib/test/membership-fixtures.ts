/**
 * Signed group membership chains for tests (Phase 3 round 2). Every call makes fresh ids and keys.
 */
import { randomUUID } from "node:crypto";

import type { GroupMembershipOp } from "@/lib/api/groups-api";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import {
  encodeMembershipBody,
  membershipHash,
  membershipSigMessage,
  type MembershipBody,
  type MembershipOpName,
  type StoredMembershipOp,
} from "@/lib/identity/group-membership";
import type { SignerKeyLookup } from "@/lib/identity/group-membership-verify";
import { p256PublicFromPrivate, signP256Software } from "@/lib/identity/signatures";

export const rnd = (n: number) => crypto.getRandomValues(new Uint8Array(n));

export type User = { userId: string; deviceId: string; priv: Uint8Array; pub: Uint8Array; mik: Uint8Array };
export function user(): User {
  const priv = rnd(32);
  return { userId: randomUUID(), deviceId: randomUUID(), priv, pub: p256PublicFromPrivate(priv), mik: rnd(32) };
}

/** Builds a signed chain step by step; \`signWith\` lets a test forge with another key. */
export function chainBuilder(groupId: string) {
  const ops: { body: Uint8Array; sig: Uint8Array; epoch: number; signer: User }[] = [];
  let lastHash: Uint8Array = new Uint8Array(32);
  const push = (signer: User, fields: Partial<MembershipBody> & { op: MembershipOpName }, signWith?: Uint8Array) => {
    const body = encodeMembershipBody({
      groupId,
      epoch: ops.length + 1,
      prevHash: lastHash,
      signerUserId: signer.userId,
      signerDeviceId: signer.deviceId,
      signerListVersion: 1,
      ...fields,
    });
    const sig = signP256Software(signWith ?? signer.priv, membershipSigMessage(body));
    ops.push({ body, sig, epoch: ops.length + 1, signer });
    lastHash = membershipHash(body);
    return body;
  };
  return {
    ops,
    genesis: (admin: User, members: User[]) =>
      push(admin, {
        op: "genesis",
        members: [
          { userId: admin.userId, role: "admin", mik: admin.mik },
          ...members.map((m) => ({ userId: m.userId, role: "member" as const, mik: m.mik })),
        ],
      }),
    add: (admin: User, subject: User, signWith?: Uint8Array) =>
      push(admin, { op: "add", subjectUserId: subject.userId, subjectMik: subject.mik }, signWith),
    remove: (admin: User, subject: User) => push(admin, { op: "remove", subjectUserId: subject.userId }),
    leave: (who: User, successor: User | null) =>
      push(who, { op: "leave", subjectUserId: who.userId, successorUserId: successor?.userId ?? null }),
    served: (): GroupMembershipOp[] =>
      ops.map((o) => ({
        epoch: o.epoch,
        bodyBase64: bytesToBase64(o.body),
        signatureBase64: bytesToBase64(o.sig),
        signerUserId: o.signer.userId,
        signerDeviceId: o.signer.deviceId,
      })),
    stored: (n: number): StoredMembershipOp[] =>
      ops.slice(0, n).map((o) => ({ epoch: o.epoch, body: o.body, signature: o.sig, signerUserId: o.signer.userId, signerDeviceId: o.signer.deviceId })),
  };
}

/** Signer lookup over a fixed set of devices; \`gone\` devices fail when the current list is required. */
export function keys(users: User[], gone: Set<string> = new Set()) {
  const calls: Parameters<SignerKeyLookup>[0][] = [];
  const lookup: SignerKeyLookup = async (a) => {
    calls.push(a);
    const u = users.find((x) => x.userId === a.userId && x.deviceId === a.deviceId);
    if (!u) return null;
    if (a.requireCurrent && gone.has(u.deviceId)) return null;
    return u.pub;
  };
  return { lookup, calls };
}
