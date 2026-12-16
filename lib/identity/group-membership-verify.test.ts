/**
 * Client-side verification of a served group membership chain (Phase 3 round 2).
 * Each test builds its own group, users, devices and keys (no shared fixtures).
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { bytesToBase64 } from "@/lib/crypto/encoding";
import { emptyChain } from "@/lib/identity/group-membership";
import { deviceListSignerKey, RECENT_SIGNER_CHECK, verifyMembershipChain } from "@/lib/identity/group-membership-verify";
import { p256PublicFromPrivate } from "@/lib/identity/signatures";
import { fakeAccount } from "@/lib/test/chain-fixtures";
import { chainBuilder, keys, rnd, user } from "@/lib/test/membership-fixtures";

const activeIds = (s: { members: { userId: string; active: boolean }[] }) =>
  s.members.filter((m) => m.active).map((m) => m.userId).sort();

describe("verifyMembershipChain", () => {
  it("accepts a correctly signed chain and returns only the new statements", async () => {
    const g = randomUUID();
    const [a, b, c] = [user(), user(), user()];
    const ch = chainBuilder(g);
    ch.genesis(a, [b]);
    ch.add(a, c);
    ch.remove(a, b);
    const k = keys([a, b, c]);
    const first = await verifyMembershipChain({ groupId: g, stored: [], served: ch.served(), signerKey: k.lookup });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.appended.map((o) => o.epoch)).toEqual([1, 2, 3]);
    expect(activeIds(first.state)).toEqual([a.userId, c.userId].sort());
    // A fresh phone verifies history against the named version, then re-checks the recent
    // signers against their current lists (only to flag, not to reject).
    expect(k.calls.slice(0, 3).every((x) => x.requireCurrent === false)).toBe(true);
    expect(k.calls.slice(3).every((x) => x.requireCurrent === true)).toBe(true);
    expect(first.staleSigners).toEqual([]);

    const k2 = keys([a, b, c]);
    const again = await verifyMembershipChain({ groupId: g, stored: ch.stored(2), served: ch.served(), signerKey: k2.lookup });
    expect(again.ok && again.appended.map((o) => o.epoch)).toEqual([3]);
    // Extending a chain this phone already verified needs the signer in the current list.
    expect(k2.calls).toEqual([expect.objectContaining({ requireCurrent: true })]);
  });

  it("rejects a forged signature (right signer ids, wrong key) and keeps the last verified state", async () => {
    const g = randomUUID();
    const [a, b, ghost] = [user(), user(), user()];
    const ch = chainBuilder(g);
    ch.genesis(a, [b]);
    ch.add(a, ghost, rnd(32)); // the server signs "a adds ghost" with a key that is not a's DSK
    const r = await verifyMembershipChain({ groupId: g, stored: ch.stored(1), served: ch.served(), signerKey: keys([a, b]).lookup });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe("bad_signature");
    expect(r.epoch).toBe(2);
    expect(activeIds(r.state)).toEqual([a.userId, b.userId].sort());
  });

  it("rejects a body edited after signing", async () => {
    const g = randomUUID();
    const [a, b] = [user(), user()];
    const ch = chainBuilder(g);
    ch.genesis(a, [b]);
    const served = ch.served();
    const body = Uint8Array.from(ch.ops[0]!.body);
    body[body.length - 1] ^= 0x01; // flip a bit of the last pinned key
    served[0] = { ...served[0]!, bodyBase64: bytesToBase64(body) };
    const r = await verifyMembershipChain({ groupId: g, stored: [], served, signerKey: keys([a, b]).lookup });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("bad_signature");
  });

  it("rejects a signer device that is not in the signer's verified device list", async () => {
    const g = randomUUID();
    const [a, b] = [user(), user()];
    const ch = chainBuilder(g);
    ch.genesis(a, [b]);
    const r = await verifyMembershipChain({ groupId: g, stored: [], served: ch.served(), signerKey: keys([b]).lookup });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("unknown_signer");
      expect(r.state.epoch).toBe(0);
    }
  });

  it("rejects a statement signed by a device that was removed since (stale device list)", async () => {
    const g = randomUUID();
    const [a, b, c] = [user(), user(), user()];
    const ch = chainBuilder(g);
    ch.genesis(a, [b]);
    ch.add(a, c);
    const r = await verifyMembershipChain({
      groupId: g,
      stored: ch.stored(1),
      served: ch.served(),
      signerKey: keys([a, b, c], new Set([a.deviceId])).lookup,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("unknown_signer");
  });

  it("rejects a rollback to a shorter chain", async () => {
    const g = randomUUID();
    const [a, b, c] = [user(), user(), user()];
    const ch = chainBuilder(g);
    ch.genesis(a, [b]);
    ch.add(a, c);
    ch.remove(a, c);
    const r = await verifyMembershipChain({ groupId: g, stored: ch.stored(3), served: ch.served().slice(0, 2), signerKey: keys([a, b, c]).lookup });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe("rollback");
    expect(r.state.epoch).toBe(3);
    expect(activeIds(r.state)).toEqual([a.userId, b.userId].sort());
  });

  it("rejects a fork: a different statement at an epoch this phone already verified", async () => {
    const g = randomUUID();
    const [a, b, c, d] = [user(), user(), user(), user()];
    const honest = chainBuilder(g);
    const genesis = honest.genesis(a, [b]);
    honest.add(a, c);
    // Rebuild the fork on the same genesis, adding d instead of c (validly signed by a!).
    const fork = chainBuilder(g);
    fork.genesis(a, [b]);
    const r0 = fork.ops[0]!;
    expect(bytesToBase64(r0.body)).toBe(bytesToBase64(genesis)); // same canonical genesis
    fork.add(a, d);
    const r = await verifyMembershipChain({ groupId: g, stored: honest.stored(2), served: fork.served(), signerKey: keys([a, b, c, d]).lookup });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe("fork");
    expect(r.epoch).toBe(2);
    expect(activeIds(r.state)).toEqual([a.userId, b.userId, c.userId].sort());
  });

  it("rejects a non-admin signer, another group's statement and a gap", async () => {
    const g = randomUUID();
    const [a, b, c] = [user(), user(), user()];
    const ch = chainBuilder(g);
    ch.genesis(a, [b]);
    ch.add(b, c); // b is only a member
    const k = keys([a, b, c]);
    const notAdmin = await verifyMembershipChain({ groupId: g, stored: [], served: ch.served(), signerKey: k.lookup });
    expect(!notAdmin.ok && notAdmin.reason).toBe("bad_chain");
    // Nothing of a failed batch is kept: the genesis alone is not returned as verified state.
    expect(notAdmin.state.epoch).toBe(0);

    const other = chainBuilder(randomUUID());
    other.genesis(a, [b]);
    const wrong = await verifyMembershipChain({ groupId: g, stored: [], served: other.served(), signerKey: k.lookup });
    expect(!wrong.ok && wrong.reason).toBe("wrong_group");

    const ok = chainBuilder(g);
    ok.genesis(a, [b]);
    ok.add(a, c);
    const gap = await verifyMembershipChain({ groupId: g, stored: [], served: ok.served().slice(1), signerKey: k.lookup });
    expect(!gap.ok && gap.reason).toBe("bad_chain");
  });

  it("an empty served chain with nothing stored is fine (legacy group)", async () => {
    const r = await verifyMembershipChain({ groupId: randomUUID(), stored: [], served: [], signerKey: keys([]).lookup });
    expect(r.ok).toBe(true);
    expect(r.state).toEqual(emptyChain());
  });
});

describe("first-sync recent signer check", () => {
  it("flags (not rejects) recent statements whose signer device has since been removed", async () => {
    const g = randomUUID();
    const [a, b, c] = [user(), user(), user()];
    const ch = chainBuilder(g);
    ch.genesis(a, [b]);
    ch.add(a, c);
    const r = await verifyMembershipChain({ groupId: g, stored: [], served: ch.served(), signerKey: keys([a, b, c], new Set([a.deviceId])).lookup });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.staleSigners.map((s) => s.epoch)).toEqual([1, 2]);
    expect(r.staleSigners[0]).toMatchObject({ userId: a.userId, deviceId: a.deviceId });
  });

  it("only the newest RECENT_SIGNER_CHECK statements are re-checked", async () => {
    const g = randomUUID();
    const [a, b] = [user(), user()];
    const others = Array.from({ length: RECENT_SIGNER_CHECK + 2 }, () => user());
    const ch = chainBuilder(g);
    ch.genesis(a, [b]);
    for (const o of others) ch.add(a, o);
    const r = await verifyMembershipChain({ groupId: g, stored: [], served: ch.served(), signerKey: keys([a, b], new Set([a.deviceId])).lookup });
    expect(r.ok && r.staleSigners.length).toBe(RECENT_SIGNER_CHECK);
    expect(r.ok && r.staleSigners[0]!.epoch).toBe(ch.ops.length - RECENT_SIGNER_CHECK + 1);
  });

  it("a chain extending stored statements reports no stale signers (it is checked strictly)", async () => {
    const g = randomUUID();
    const [a, b, c] = [user(), user(), user()];
    const ch = chainBuilder(g);
    ch.genesis(a, [b]);
    ch.add(a, c);
    const r = await verifyMembershipChain({ groupId: g, stored: ch.stored(1), served: ch.served(), signerKey: keys([a, b, c]).lookup });
    expect(r.ok && r.staleSigners).toEqual([]);
  });
});

describe("deviceListSignerKey", () => {
  it("uses the named version, refreshes once, and needs the current list only when asked", async () => {
    const acct = await fakeAccount(1);
    const priv = rnd(32);
    const dev = { deviceId: randomUUID(), identityKey: new Uint8Array([5, ...rnd(32)]), dskPublic: p256PublicFromPrivate(priv), hwLevel: "SE" as const };
    acct.addDevice(dev); // v2: device added (MIK-signed → active now)
    const namedVersion = acct.latest().list.version;
    acct.revoke(dev.deviceId); // v3: removed again
    let visible = acct.chain.slice(0, 2);
    const refresh = vi.fn(async () => {
      visible = acct.chain.slice();
    });
    const store = { chain: async () => visible.map((signed) => ({ signed })) } as never;
    const lookup = deviceListSignerKey({ deviceListStore: store, refresh, now: () => Date.now() + 1 });
    const hist = await lookup({ userId: acct.userId, deviceId: dev.deviceId, listVersion: namedVersion, requireCurrent: false });
    expect(hist && bytesToBase64(hist)).toBe(bytesToBase64(dev.dskPublic));
    expect(refresh).not.toHaveBeenCalled();
    const cur = await lookup({ userId: acct.userId, deviceId: dev.deviceId, listVersion: namedVersion, requireCurrent: true });
    expect(cur).toBeNull();
    expect(refresh).toHaveBeenCalledTimes(1);
    await lookup({ userId: acct.userId, deviceId: dev.deviceId, listVersion: namedVersion, requireCurrent: true });
    expect(refresh).toHaveBeenCalledTimes(1);
    const unknown = await lookup({ userId: acct.userId, deviceId: randomUUID(), listVersion: 1, requireCurrent: false });
    expect(unknown).toBeNull();
  });
});
