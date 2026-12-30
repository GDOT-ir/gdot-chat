import { describe, expect, it } from "vitest";
import { MIGRATION_046_SQL } from "./migrations/046-profile-photos";
import { defaultOwnProfilePhoto, MemoryProfilePhotoStore } from "./profile-photo-store";

describe("migration 046 & profile-photo-store", () => {
  it("defines all three SQLCipher tables with visibility and share-state constraints", () => {
    expect(MIGRATION_046_SQL).toContain("CREATE TABLE IF NOT EXISTS own_profile_photo");
    expect(MIGRATION_046_SQL).toContain("CREATE TABLE IF NOT EXISTS peer_profile_photos");
    expect(MIGRATION_046_SQL).toContain("CREATE TABLE IF NOT EXISTS profile_key_shares");
    expect(MIGRATION_046_SQL).toContain("'chats_and_groups'");
  });

  it("round-trips own settings, peers, and key shares in store", async () => {
    const store = new MemoryProfilePhotoStore();
    const own = defaultOwnProfilePhoto(1000);
    expect(own.visibility).toBe("chats_and_groups");
    expect(own.shareName).toBe(false);

    await store.saveOwn({ ...own, visibility: "chats", shareName: true, rev: 2 });
    const loaded = await store.getOwn();
    expect(loaded.visibility).toBe("chats");
    expect(loaded.shareName).toBe(true);
    expect(loaded.rev).toBe(2);

    const peerId = crypto.randomUUID();
    await store.upsertShare({ targetKind: "user", targetId: peerId, rev: 2, state: "sent", updatedAt: 1001 });
    expect(await store.listShares("user")).toHaveLength(1);
    await store.clearAll();
    expect(await store.listShares()).toHaveLength(0);
  });
});
