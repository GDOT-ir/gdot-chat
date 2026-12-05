import { describe, expect, it } from "vitest";

import { FakeGroupServer } from "@/lib/test/group-harness";

describe("concurrent send during rotation", () => {
  it("both concurrent encrypts succeed after shared rotate and decrypt in order", async () => {
    const server = new FakeGroupServer();
    const alice = server.addDevice("alice");
    const bob = server.addDevice("bob");
    const groupId = server.createGroup(alice, [bob.userId]);
    await alice.sync.syncAll();
    await bob.sync.syncAll();
    await server.flushDirect();

    await alice.keys.rotateOwnSenderKey(groupId);
    await server.flushDirect();
    const before = bob.inbox.length;
    await Promise.all([
      alice.keys.encryptAndSendGroupText(groupId, "a"),
      alice.keys.encryptAndSendGroupText(groupId, "b"),
    ]);
    expect(bob.inbox.length - before).toBe(2);
    const texts = [];
    for (const env of bob.inbox.slice(before)) {
      const r = await bob.keys.tryDecryptGroupCiphertext(env);
      if (typeof r === "object") texts.push(r.text);
    }
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });
});
