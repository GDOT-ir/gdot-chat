import { describe, expect, it } from "vitest";

import { MAX_IMPORTED_CONTACTS, contactSnapshot, importLinkedContacts } from "@/lib/identity/linked-contacts";
import { MemoryConversationStore } from "@/lib/test/memory-stores";

const id = () => crypto.randomUUID();

describe("linked contacts (step 8 contact snapshot)", () => {
  it("snapshot → import round-trip creates one chat per contact on the new phone", async () => {
    const old = new MemoryConversationStore();
    const contacts = Array.from({ length: 3 }, () => ({ peerUserId: id(), peerUsername: `u_${id().slice(0, 6)}`, peerDeviceId: id() }));
    for (const c of contacts) await old.upsert({ id: id(), ...c, lastMessagePreview: "secret text", lastMessageAt: 1, unreadCount: 2 });
    const snap = await contactSnapshot(old);
    expect(snap).toHaveLength(3);
    expect(JSON.stringify(snap)).not.toContain("secret text"); // no message content travels
    const fresh = new MemoryConversationStore();
    expect(await importLinkedContacts(fresh, snap, id())).toBe(3);
    for (const c of contacts) expect(await fresh.getByPeer(c.peerUserId)).toMatchObject({ peerUsername: c.peerUsername, peerDeviceId: c.peerDeviceId, unreadCount: 0 });
  });

  it("skips self, duplicates, malformed entries and empty names; caps the count", async () => {
    const self = id();
    const ok = { userId: id(), username: "ok", deviceId: id() };
    const store = new MemoryConversationStore();
    const n = await importLinkedContacts(
      store,
      [
        ok,
        { ...ok },
        { userId: self, username: "me", deviceId: id() },
        { userId: "nope", username: "bad", deviceId: id() },
        { userId: id(), username: "   ", deviceId: id() },
        { userId: id(), username: "nodevice" },
        null as never,
      ],
      self,
    );
    expect(n).toBe(1);
    expect(await store.listAll()).toHaveLength(1);
    const many = Array.from({ length: MAX_IMPORTED_CONTACTS + 5 }, () => ({ userId: id(), username: "x", deviceId: id() }));
    expect(await importLinkedContacts(new MemoryConversationStore(), many, self)).toBe(MAX_IMPORTED_CONTACTS);
  });
});
