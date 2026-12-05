import { describe, expect, it } from "vitest";

import { FakeGroupServer } from "@/lib/test/group-harness";

/**
 * Multi-party group flow over the in-memory relay. Each device owns its stores;
 * membership arrives only via GroupSyncService (server truth) — the previous
 * version seeded every participant into one shared store, hiding BUG-01.
 */
describe("group chat multi-user E2E", () => {
  it("3 users (alice 2 devices): non-creator sends, remove, re-add", async () => {
    const server = new FakeGroupServer();
    const alice = server.addDevice("alice");
    const alicePhone = server.addDevice("alice-phone", alice.userId);
    const bob = server.addDevice("bob");
    const carol = server.addDevice("carol");
    const groupId = server.createGroup(alice, [bob.userId, carol.userId]);

    // Each device syncs on its own schedule (start-up / list load / "created").
    for (const d of [alice, bob, carol, alicePhone]) await d.sync.syncAll();
    await server.flushDirect();

    await alice.keys.encryptAndSendGroupText(groupId, "hello-all");
    for (const d of [bob, carol, alicePhone]) {
      expect(await server.readLatestFrom(d, alice)).toEqual({ text: "hello-all" });
    }
    // Non-creator member sends and everyone (incl. alice's 2nd device) decrypts.
    await carol.keys.encryptAndSendGroupText(groupId, "carol-here");
    for (const d of [alice, alicePhone, bob]) {
      expect(await server.readLatestFrom(d, carol)).toEqual({ text: "carol-here" });
    }

    // Remove carol → remaining devices rotate after their own sync.
    server.removeMember(groupId, carol.userId);
    for (const d of [alice, alicePhone, bob, carol]) await d.sync.syncGroup(groupId);
    await server.flushDirect();

    await alice.keys.encryptAndSendGroupText(groupId, "secret-after-remove");
    expect(await server.readLatestFrom(bob, alice)).toEqual({ text: "secret-after-remove" });
    expect(await server.readLatestFrom(alicePhone, alice)).toEqual({
      text: "secret-after-remove",
    });
    const leaked = bob.inbox.at(-1)!;
    expect(await carol.keys.tryDecryptGroupCiphertext(leaked)).toBe("missing_key");

    // Re-add carol → she syncs, joins, gets current keys and can read NEW messages.
    server.addMember(groupId, carol.userId);
    for (const d of [alice, alicePhone, bob, carol]) await d.sync.syncGroup(groupId);
    await server.flushDirect();

    await bob.keys.encryptAndSendGroupText(groupId, "welcome-back");
    expect(await server.readLatestFrom(carol, bob)).toEqual({ text: "welcome-back" });
    await carol.keys.encryptAndSendGroupText(groupId, "thanks");
    expect(await server.readLatestFrom(alicePhone, carol)).toEqual({ text: "thanks" });
  });
});
