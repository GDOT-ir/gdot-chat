import { describe, expect, it } from "vitest";

import { FakeGroupServer } from "@/lib/test/group-harness";

/**
 * BUG-01: membership reaches every device through GroupSyncService (server truth),
 * never by seeding other users' rows.
 */
describe("GroupSyncService (BUG-01)", () => {
  async function setup() {
    const server = new FakeGroupServer();
    const alice = server.addDevice("alice");
    const bob = server.addDevice("bob");
    const carol = server.addDevice("carol");
    const groupId = server.createGroup(alice, [bob.userId, carol.userId]);
    return { server, alice, bob, carol, groupId };
  }

  it("copies server membership into an invited member's local store", async () => {
    const { server, alice, bob, carol, groupId } = await setup();
    // Before sync, the invited member knows nothing (this is the bug).
    expect(await bob.groupStore.listMembers(groupId, true)).toEqual([]);

    const [res] = await bob.sync.syncAll();
    await server.flushDirect();
    expect(res).toMatchObject({ groupId, status: "synced", joined: true });

    const members = await bob.groupStore.listMembers(groupId, true);
    expect(members.map((m) => m.userId).sort()).toEqual(
      [alice.userId, bob.userId, carol.userId].sort(),
    );
    expect(members.find((m) => m.userId === alice.userId)?.role).toBe("admin");
    const g = await bob.groupStore.getGroup(groupId);
    expect(g).toMatchObject({ createdByUserId: alice.userId, myRole: "member" });
  });

  it("a NON-creator member can send and every other member decrypts", async () => {
    const { server, alice, bob, carol, groupId } = await setup();
    for (const d of [alice, bob, carol]) await d.sync.syncAll();
    await server.flushDirect();

    const text = `from-bob-${crypto.randomUUID()}`;
    await bob.keys.encryptAndSendGroupText(groupId, text);
    expect(await server.readLatestFrom(alice, bob)).toEqual({ text });
    expect(await server.readLatestFrom(carol, bob)).toEqual({ text });

    const text2 = `from-carol-${crypto.randomUUID()}`;
    await carol.keys.encryptAndSendGroupText(groupId, text2);
    expect(await server.readLatestFrom(alice, carol)).toEqual({ text: text2 });
    expect(await server.readLatestFrom(bob, carol)).toEqual({ text: text2 });
  });

  it("works when only the sender has synced: recipients refresh on first distribution", async () => {
    const { server, alice, bob, groupId } = await setup();
    await bob.sync.syncAll(); // alice never ran a sync for this group
    await server.flushDirect();
    const text = `early-${crypto.randomUUID()}`;
    await bob.keys.encryptAndSendGroupText(groupId, text);
    expect(await server.readLatestFrom(alice, bob)).toEqual({ text });
    expect((await alice.groupStore.listMembers(groupId, true)).length).toBe(3);
  });

  it("removal: remaining members rotate, removed member is marked out and cannot decrypt", async () => {
    const { server, alice, bob, carol, groupId } = await setup();
    for (const d of [alice, bob, carol]) await d.sync.syncAll();
    await server.flushDirect();
    const bobKeyBefore = await bob.keyStore.getOwn(groupId, bob.userId, bob.deviceId);

    server.removeMember(groupId, carol.userId);
    const [a, b, c] = [
      await alice.sync.syncGroup(groupId),
      await bob.sync.syncGroup(groupId),
      await carol.sync.syncGroup(groupId),
    ];
    await server.flushDirect();
    expect(a).toMatchObject({ rotated: true, removed: [carol.userId] });
    expect(b).toMatchObject({ rotated: true, removed: [carol.userId] });
    expect(c.status).toBe("not_member");
    expect(
      (await carol.groupStore.listMembers(groupId, true)).some((m) => m.userId === carol.userId),
    ).toBe(false);

    const bobKeyAfter = await bob.keyStore.getOwn(groupId, bob.userId, bob.deviceId);
    expect(bobKeyAfter?.keyId).not.toBe(bobKeyBefore?.keyId);

    const secret = `after-remove-${crypto.randomUUID()}`;
    await bob.keys.encryptAndSendGroupText(groupId, secret);
    expect(await server.readLatestFrom(alice, bob)).toEqual({ text: secret });
    // Server no longer fans out to carol, and her old key can't open the new one.
    const forged = alice.inbox.at(-1)!;
    expect(await carol.keys.tryDecryptGroupCiphertext(forged)).toBe("missing_key");
  });

  it("addition: existing members share keys, the new member catches up", async () => {
    const { server, alice, bob, carol, groupId } = await setup();
    for (const d of [alice, bob, carol]) await d.sync.syncAll();
    await server.flushDirect();
    const dave = server.addDevice("dave");
    server.addMember(groupId, dave.userId);
    for (const d of [alice, bob, carol]) {
      const r = await d.sync.syncGroup(groupId);
      expect(r.added).toEqual([dave.userId]);
      expect(r.rotated).toBe(false);
    }
    const dr = await dave.sync.syncGroup(groupId);
    expect(dr.joined).toBe(true);
    await server.flushDirect();

    const text = `welcome-${crypto.randomUUID()}`;
    await carol.keys.encryptAndSendGroupText(groupId, text);
    expect(await server.readLatestFrom(dave, carol)).toEqual({ text });
    const fromDave = `hi-${crypto.randomUUID()}`;
    await dave.keys.encryptAndSendGroupText(groupId, fromDave);
    expect(await server.readLatestFrom(bob, dave)).toEqual({ text: fromDave });
  });

  it("linked second device of a member gets keys and can send", async () => {
    const { server, alice, bob, carol, groupId } = await setup();
    const bobPhone = server.addDevice("bob-phone", bob.userId);
    for (const d of [alice, bob, carol, bobPhone]) await d.sync.syncAll();
    await server.flushDirect();
    const text = `phone-${crypto.randomUUID()}`;
    await bobPhone.keys.encryptAndSendGroupText(groupId, text);
    expect(await server.readLatestFrom(alice, bobPhone)).toEqual({ text });
    expect(await server.readLatestFrom(bob, bobPhone)).toEqual({ text });
  });

  it("syncAll marks us out of a group the server no longer lists", async () => {
    const { server, alice, bob, groupId } = await setup();
    await bob.sync.syncAll();
    await server.flushDirect();
    server.removeMember(groupId, bob.userId);
    const results = await bob.sync.syncAll();
    expect(results.find((r) => r.groupId === groupId)?.status).toBe("not_member");
    expect(
      (await bob.groupStore.listMembers(groupId, true)).some((m) => m.userId === bob.userId),
    ).toBe(false);
    void alice;
  });

  it("concurrent syncs of one group are serialized (single rotation)", async () => {
    const { server, alice, bob, carol, groupId } = await setup();
    for (const d of [alice, bob, carol]) await d.sync.syncAll();
    await server.flushDirect();
    server.removeMember(groupId, carol.userId);
    const results = await Promise.all([
      alice.sync.syncGroup(groupId),
      alice.sync.syncGroup(groupId),
      alice.sync.handleMembershipEvent({ groupId, change: "removed" }),
    ]);
    expect(results.filter((r) => r.rotated)).toHaveLength(1);
  });

  it("is a no-op before the local identity is known", async () => {
    const server = new FakeGroupServer();
    const alice = server.addDevice("alice");
    const { GroupSyncService } = await import("@/lib/session/group-sync-service");
    const sync = new GroupSyncService({
      groupsApi: server.apiFor(alice),
      groupStore: alice.groupStore,
      senderKeys: alice.keys,
      localUserId: () => null,
    });
    expect(await sync.syncAll()).toEqual([]);
  });
});
