import { describe, expect, it } from "vitest";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import {
  isNewerProfileRevision,
  isVisibilityNarrower,
  OWN_PROFILE_SYNC_TYPE,
  parseOwnProfileSync,
  parseProfileControl,
  PROFILE_CONTROL_TYPE,
  serializeOwnProfileSync,
  serializeProfileControl,
} from "./profile-payload";

describe("profile-payload", () => {
  it("serializes and parses gdot.profile.v1 with photo, preview, and name", () => {
    const key = bytesToBase64(new Uint8Array(32).fill(1));
    const sha256 = bytesToBase64(new Uint8Array(32).fill(2));
    const dev = crypto.randomUUID();
    const versionId = crypto.randomUUID();
    const blobId = crypto.randomUUID();

    const json = serializeProfileControl({
      type: PROFILE_CONTROL_TYPE,
      rev: 3,
      dev,
      versionId,
      key,
      photo: { blobId, sha256, size: 32792, preview: "AAAA", serverDomain: "Example.COM", downloadToken: "tok" },
      name: "BBBB",
    });

    const parsed = parseProfileControl(json);
    expect(parsed).not.toBeNull();
    expect(parsed?.rev).toBe(3);
    expect(parsed?.photo?.serverDomain).toBe("example.com");
    expect(parsed?.name).toBe("BBBB");
  });

  it("parses removal message (key: null) and rejects malformed messages", () => {
    const dev = crypto.randomUUID();
    const removal = parseProfileControl(
      serializeProfileControl({ type: PROFILE_CONTROL_TYPE, rev: 4, dev, key: null }),
    );
    expect(removal).toEqual({ type: PROFILE_CONTROL_TYPE, rev: 4, dev, key: null });

    expect(parseProfileControl(JSON.stringify({ type: PROFILE_CONTROL_TYPE, rev: 0, dev, key: null }))).toBeNull();
    expect(parseProfileControl(JSON.stringify({ type: PROFILE_CONTROL_TYPE, rev: 1, dev: "not-a-uuid", key: null }))).toBeNull();
    expect(parseProfileControl(JSON.stringify({ type: PROFILE_CONTROL_TYPE, rev: 1, dev, key: "short" }))).toBeNull();
  });

  it("serializes and parses status-only gdot.profile.v1 share and revocation with strict validation", () => {
    const dev = crypto.randomUUID();
    const statusKey = bytesToBase64(new Uint8Array(32).fill(0x5a));

    const shareJson = serializeProfileControl({
      type: PROFILE_CONTROL_TYPE,
      rev: 2,
      dev,
      statusRev: 2,
      statusSlotIndex: 4219,
      statusKey,
      statusServerDomain: "Chat.Example.ORG",
    });
    const parsedShare = parseProfileControl(shareJson);
    expect(parsedShare).toEqual({
      type: PROFILE_CONTROL_TYPE,
      rev: 2,
      dev,
      statusRev: 2,
      statusSlotIndex: 4219,
      statusKey,
      statusServerDomain: "chat.example.org",
    });

    const revokeJson = serializeProfileControl({
      type: PROFILE_CONTROL_TYPE,
      rev: 3,
      dev,
      statusRev: 3,
      statusSlotIndex: null,
      statusKey: null,
    });
    const parsedRevoke = parseProfileControl(revokeJson);
    expect(parsedRevoke).toEqual({
      type: PROFILE_CONTROL_TYPE,
      rev: 3,
      dev,
      statusRev: 3,
      statusSlotIndex: null,
      statusKey: null,
    });

    // Strict validation rejections:
    // 1. Neither profile key nor status fields
    expect(parseProfileControl(JSON.stringify({ type: PROFILE_CONTROL_TYPE, rev: 1, dev }))).toBeNull();
    // 2. Negative or non-integer slot index
    expect(parseProfileControl(JSON.stringify({ type: PROFILE_CONTROL_TYPE, rev: 1, dev, statusRev: 1, statusSlotIndex: -1, statusKey }))).toBeNull();
    expect(parseProfileControl(JSON.stringify({ type: PROFILE_CONTROL_TYPE, rev: 1, dev, statusRev: 1, statusSlotIndex: 1.5, statusKey }))).toBeNull();
    // 3. Invalid statusKey length
    expect(parseProfileControl(JSON.stringify({ type: PROFILE_CONTROL_TYPE, rev: 1, dev, statusRev: 1, statusSlotIndex: 5, statusKey: bytesToBase64(new Uint8Array(16)) }))).toBeNull();
    // 4. Mixed null / non-null statusKey & statusSlotIndex
    expect(parseProfileControl(JSON.stringify({ type: PROFILE_CONTROL_TYPE, rev: 1, dev, statusRev: 1, statusSlotIndex: 5, statusKey: null }))).toBeNull();
    expect(parseProfileControl(JSON.stringify({ type: PROFILE_CONTROL_TYPE, rev: 1, dev, statusRev: 1, statusSlotIndex: null, statusKey }))).toBeNull();
    // 5. Missing or invalid statusRev when status fields present
    expect(parseProfileControl(JSON.stringify({ type: PROFILE_CONTROL_TYPE, rev: 1, dev, statusSlotIndex: 5, statusKey }))).toBeNull();
    expect(parseProfileControl(JSON.stringify({ type: PROFILE_CONTROL_TYPE, rev: 1, dev, statusRev: 0, statusSlotIndex: 5, statusKey }))).toBeNull();
    // 6. Invalid statusServerDomain
    expect(parseProfileControl(JSON.stringify({ type: PROFILE_CONTROL_TYPE, rev: 1, dev, statusRev: 1, statusSlotIndex: 5, statusKey, statusServerDomain: "not a domain!!" }))).toBeNull();
  });

  it("serializes and parses gdot.own.profile.v1", () => {
    const dev = crypto.randomUUID();
    const json = serializeOwnProfileSync({
      type: OWN_PROFILE_SYNC_TYPE,
      rev: 2,
      dev,
      visibility: "chats",
      shareName: true,
      displayName: "Arian",
      versionId: crypto.randomUUID(),
      key: bytesToBase64(new Uint8Array(32).fill(9)),
      photo: null,
    });
    const parsed = parseOwnProfileSync(json);
    expect(parsed?.visibility).toBe("chats");
    expect(parsed?.shareName).toBe(true);
    expect(parsed?.displayName).toBe("Arian");
  });

  it("compares visibility narrowing and revision ordering deterministically", () => {
    expect(isVisibilityNarrower("chats_and_groups", "chats")).toBe(true);
    expect(isVisibilityNarrower("chats", "nobody")).toBe(true);
    expect(isVisibilityNarrower("chats", "chats_and_groups")).toBe(false);
    expect(isVisibilityNarrower("chats", "chats")).toBe(false);

    expect(isNewerProfileRevision({ rev: 2, dev: "a" }, { rev: 1, dev: "z" })).toBe(true);
    expect(isNewerProfileRevision({ rev: 1, dev: "z" }, { rev: 2, dev: "a" })).toBe(false);
    expect(isNewerProfileRevision({ rev: 2, dev: "b" }, { rev: 2, dev: "a" })).toBe(true);
    expect(isNewerProfileRevision({ rev: 2, dev: "a" }, { rev: 2, dev: "b" })).toBe(false);
  });

  it("rejects photo descriptor without downloadToken", () => {
    const key = bytesToBase64(new Uint8Array(32).fill(1));
    const sha256 = bytesToBase64(new Uint8Array(32).fill(2));
    const dev = crypto.randomUUID();
    const versionId = crypto.randomUUID();
    const blobId = crypto.randomUUID();

    const missingTok = JSON.stringify({
      type: PROFILE_CONTROL_TYPE,
      rev: 1,
      dev,
      versionId,
      key,
      photo: { blobId, sha256, size: 32792 },
    });
    expect(parseProfileControl(missingTok)).toBeNull();
  });
});
