/**
 * Phase 3 round 2: signing membership changes on this phone. Multi-add statements chain on each
 * other, the last admin names a successor, and nothing is signed without a verified local chain.
 * Fresh group, users and keys per test.
 */
import { describe, expect, it, vi } from "vitest";

import type { GroupsApi } from "@/lib/api/groups-api";
import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import { decodeSignedMembership, membershipHash } from "@/lib/identity/group-membership";
import { verifyMembershipChain } from "@/lib/identity/group-membership-verify";
import type { OwnIdentity } from "@/lib/identity/own-identity-store";
import { signP256Software } from "@/lib/identity/signatures";
import {
  installMembershipSigning,
  MembershipSignError,
  signAdds,
  signLeave,
  type MembershipSignerDeps,
} from "@/lib/session/group-membership-sign";
import { chainBuilder, keys, user, type User } from "@/lib/test/membership-fixtures";

function signer(me: User, everyone: User[], ops: ReturnType<typeof chainBuilder>, verified: Set<string> | null = null): MembershipSignerDeps {
  return {
    own: { userId: me.userId, deviceId: me.deviceId, dskAlias: "dsk" } as OwnIdentity,
    hardwareKeys: { sign: async (_alias: string, msg: Uint8Array) => signP256Software(me.priv, msg) } as never,
    deviceListStore: { latest: async () => ({ signed: { list: { version: 1 } } }) } as never,
    mikOf: async (userId) => everyone.find((u) => u.userId === userId)!.mik,
    localOps: async () => ops.stored(ops.ops.length),
    ...(verified ? { isVerified: async (id: string) => verified.has(id) } : {}),
  };
}

/** The served chain after appending the signed wires, as the server would store them. */
function servedWith(ops: ReturnType<typeof chainBuilder>, wires: string[]) {
  const base = ops.served();
  return [
    ...base,
    ...wires.map((w, i) => {
      const d = decodeSignedMembership(base64ToBytes(w));
      return {
        epoch: base.length + i + 1,
        bodyBase64: bytesToBase64(d.body),
        signatureBase64: bytesToBase64(d.signature),
        signerUserId: d.op.signerUserId,
        signerDeviceId: d.op.signerDeviceId,
      };
    }),
  ];
}

describe("membership signing", () => {
  it("multi-add: each statement chains on the one just signed and the whole batch verifies", async () => {
    const [me, b, c, d] = [user(), user(), user(), user()];
    const g = crypto.randomUUID();
    const ops = chainBuilder(g);
    ops.genesis(me, [b]);
    const wires = await signAdds(signer(me, [me, b, c, d], ops), g, [c.userId, d.userId]);
    expect(wires).toHaveLength(2);
    const [first, second] = wires.map((w) => decodeSignedMembership(base64ToBytes(w)));
    expect(first!.op.epoch).toBe(2);
    expect(second!.op.epoch).toBe(3);
    expect(bytesToBase64(second!.op.prevHash)).toBe(bytesToBase64(membershipHash(first!.body)));
    const v = await verifyMembershipChain({ groupId: g, stored: ops.stored(1), served: servedWith(ops, wires), signerKey: keys([me]).lookup });
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.state.members.filter((m) => m.active)).toHaveLength(4);
  });

  it("re-adding a former member signs a rejoin; a non-admin cannot add", async () => {
    const [me, b, c] = [user(), user(), user()];
    const g = crypto.randomUUID();
    const ops = chainBuilder(g);
    ops.genesis(me, [b, c]);
    ops.remove(me, c);
    const [w] = await signAdds(signer(me, [me, b, c], ops), g, [c.userId]);
    expect(decodeSignedMembership(base64ToBytes(w!)).op.op).toBe("rejoin");
    await expect(signAdds(signer(b, [me, b, c], ops), g, [c.userId])).rejects.toMatchObject({ code: "NOT_ADMIN" });
  });

  it("refuses to sign without a verified local chain (legacy group) with a clear message", async () => {
    const [me, b] = [user(), user()];
    const g = crypto.randomUUID();
    const empty = chainBuilder(g);
    const err = await signLeave(signer(me, [me, b], empty), g).catch((e) => e);
    expect(err).toBeInstanceOf(MembershipSignError);
    expect(err.code).toBe("NO_CHAIN");
    expect(err.message).toMatch(/not confirmed yet/);
  });

  it("last admin leaving names a successor: a verified member first, else the oldest member", async () => {
    const [me, b, c] = [user(), user(), user()];
    const g = crypto.randomUUID();
    const ops = chainBuilder(g);
    ops.genesis(me, [b]);
    ops.add(me, c);
    const oldest = await signLeave(signer(me, [me, b, c], ops), g);
    expect(oldest.successorUserId).toBe(b.userId);
    const pref = await signLeave(signer(me, [me, b, c], ops, new Set([c.userId])), g);
    expect(pref.successorUserId).toBe(c.userId);
    const v = await verifyMembershipChain({ groupId: g, stored: ops.stored(2), served: servedWith(ops, [pref.wire]), signerKey: keys([me]).lookup });
    expect(v.ok).toBe(true);
    if (v.ok) {
      expect(v.state.members.find((m) => m.userId === c.userId)).toMatchObject({ role: "admin", active: true });
      expect(v.state.members.find((m) => m.userId === me.userId)?.active).toBe(false);
    }
  });

  it("the only member leaving needs no successor; a plain member leaving names none", async () => {
    const [me, b] = [user(), user()];
    const g = crypto.randomUUID();
    const alone = chainBuilder(g);
    alone.genesis(me, []);
    const solo = await signLeave(signer(me, [me], alone), g);
    expect(solo.successorUserId).toBeNull();
    const v = await verifyMembershipChain({ groupId: g, stored: alone.stored(1), served: servedWith(alone, [solo.wire]), signerKey: keys([me]).lookup });
    expect(v.ok).toBe(true);

    const g2 = crypto.randomUUID();
    const two = chainBuilder(g2);
    two.genesis(b, [me]);
    expect((await signLeave(signer(me, [me, b], two), g2)).successorUserId).toBeNull();
  });

  it("installMembershipSigning syncs first, signs adds as one chained batch, and never posts unsigned", async () => {
    const [me, b, c, d] = [user(), user(), user(), user()];
    const g = crypto.randomUUID();
    const ops = chainBuilder(g);
    const order: string[] = [];
    const rawAdd = vi.fn(async (_g: string, _ids: string[], _sigs?: string[]) => {
      order.push("post");
    });
    const rawLeave = vi.fn(async () => undefined);
    const api = { create: vi.fn(), addMembers: rawAdd, removeMember: vi.fn(), leave: rawLeave } as unknown as GroupsApi;
    installMembershipSigning(api, {
      signer: async () => signer(me, [me, b, c, d], ops),
      syncGroup: async () => {
        order.push("sync");
      },
      newGroupId: () => g,
    });
    // Legacy group: nothing verified locally → no unsigned post.
    await expect(api.leave(g)).rejects.toMatchObject({ code: "NO_CHAIN" });
    expect(rawLeave).not.toHaveBeenCalled();

    ops.genesis(me, [b]);
    await api.addMembers(g, [c.userId, d.userId, c.userId]);
    expect(order).toEqual(["sync", "sync", "post"]);
    const [, ids, sigs] = rawAdd.mock.calls[0]!;
    expect(ids).toEqual([c.userId, d.userId]);
    expect(sigs).toHaveLength(2);
  });
});
