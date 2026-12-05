import { describe, expect, it } from "vitest";

import { FakeGroupServer } from "@/lib/test/group-harness";

/** Membership comes only from server sync on each device (no TST-02 seeding). */
describe("GroupSenderKeyService E2E remove→rotate", () => {
  it("rotated key after remove: removed member's old state cannot decrypt", async () => {
    const server = new FakeGroupServer();
    const alice = server.addDevice("alice");
    const bob = server.addDevice("bob");
    const carol = server.addDevice("carol");
    const groupId = server.createGroup(alice, [bob.userId, carol.userId]);
    for (const d of [alice, bob, carol]) await d.sync.syncAll();
    await server.flushDirect();

    await alice.keys.encryptAndSendGroupText(groupId, "visible");
    expect(await server.readLatestFrom(bob, alice)).toEqual({ text: "visible" });

    server.removeMember(groupId, bob.userId);
    const directBefore = server.pendingDirect.length;
    const r = await alice.sync.syncGroup(groupId);
    expect(r.rotated).toBe(true);
    // Bob is no longer a member → the rotated key is distributed to carol only.
    const sentTo = server.pendingDirect.slice(directBefore).map((p) => p.toDeviceId);
    expect(sentTo).toContain(carol.deviceId);
    expect(sentTo).not.toContain(bob.deviceId);
    await carol.sync.syncGroup(groupId);
    await server.flushDirect();

    await alice.keys.encryptAndSendGroupText(groupId, "secret");
    const wire = carol.inbox.at(-1)!;
    expect(await carol.keys.tryDecryptGroupCiphertext(wire)).toEqual({ text: "secret" });
    // Even if a malicious server delivered it to Bob, he has no key for it.
    expect(await bob.keys.tryDecryptGroupCiphertext(wire)).toBe("missing_key");
  });
});
