/**
 * FEAT-47: Signed Contact QR / fragment-only invite link unit tests.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it, vi } from "vitest";

import { bytesToBase64, bytesToBase64Url, bytesToText, base64UrlToBytes, textToBytes } from "@/lib/crypto/encoding";
import { generateDeliveryAccessKey } from "@/lib/crypto/sealed-sender";
import type { SealedSenderApi } from "@/lib/api/sealed-sender-api";
import { InMemorySealedSenderStore, SealedSenderService } from "@/lib/session/sealed-sender-service";
import {
  acceptContactInvite,
  computeMikFingerprint,
  CONTACT_INVITE_SCHEME,
  createSignedContactInvite,
  DEFAULT_CONTACT_INVITE_TTL_MS,
  encodeContactInviteLink,
  isContactInviteUrl,
  MAX_CONTACT_INVITE_TTL_MS,
  parseContactInviteLink,
  verifyContactInvite,
  type ContactInvitePayloadV1,
} from "@/lib/identity/contact-qr";
import type { IDeviceListStore, StoredDeviceList } from "@/lib/identity/device-list-store";
import { normalizeServerDomain } from "@/lib/federation/handle-parser";
import {
  consumePendingContactInvite,
  hasPendingContactInvite,
  setPendingContactInvite,
} from "@/lib/navigation/pending-contact-invite";
import { parseServerInfo } from "@/lib/servers/server-info";

function makeAccount(userId: string, deviceIds: string[]) {
  const mikSeed = new Uint8Array(32).fill(userId.charCodeAt(0));
  const uskSeed = new Uint8Array(32).fill(userId.charCodeAt(0) + 17);
  const mikPublic = ed25519.getPublicKey(mikSeed);
  const uskPublic = ed25519.getPublicKey(uskSeed);
  const stored = {
    signed: {
      body: new Uint8Array(0),
      signer: { kind: "MIK" },
      sigs: [],
      list: {
        accountId: userId,
        version: 2,
        prevHash: new Uint8Array(32),
        issuedAt: 1_700_000_000_000,
        mikPublic,
        uskPublic,
        uskCertSig: ed25519.sign(uskPublic, mikSeed),
        policy: { pendingWindowHours: 48, addMode: "pending", removeByDevices: "off" },
        devices: deviceIds.map((id) => ({
          deviceId: id,
          identityKey: new Uint8Array(33),
          dskPublic: new Uint8Array(65),
          dskCert: { kind: "MIK", sig: ed25519.sign(new Uint8Array(32), mikSeed) },
          hwLevel: "SOFTWARE",
          state: "ACTIVE",
          addedInVersion: 1,
          activatesAt: null,
          encName: new Uint8Array(0),
        })),
        removed: [],
      },
    },
    listHash: new Uint8Array(32),
    verifiedAt: 1_700_000_000_000,
  } as unknown as StoredDeviceList;

  const deviceListStore: Pick<IDeviceListStore, "latest"> = {
    latest: vi.fn(async (uid: string) => (uid === userId ? stored : null)),
  };
  const peerDirectory = {
    verifiedDevices: vi.fn(async (uid: string) =>
      uid === userId
        ? { userId, devices: deviceIds.map((deviceId) => ({ deviceId })), blocked: null, version: 2 }
        : { userId: uid, devices: [], blocked: "no_verified_list", version: 0 },
    ),
  };
  return { userId, mikPublic, uskSeed, deviceListStore, peerDirectory };
}

describe("FEAT-47 Contact QR / fragment-only invite link", () => {
  const NOW = 1_700_000_100_000;

  it("creates, encodes fragment-only, parses, verifies, and accepts a valid signed invite", async () => {
    const bob = makeAccount("bob-1111-4111-8111-000000000001", ["dev-bob-1"]);
    const bobDk = bytesToBase64(generateDeliveryAccessKey());
    const payload = createSignedContactInvite({
      userId: bob.userId,
      serverDomain: "Chat.Example.COM",
      devices: [{ deviceId: "dev-bob-1", dk: bobDk }],
      mikPublic: bob.mikPublic,
      uskSeed: bob.uskSeed,
      issuedAt: NOW,
      ttlMs: DEFAULT_CONTACT_INVITE_TTL_MS,
    });
    const link = encodeContactInviteLink(payload);
    expect(link.startsWith(CONTACT_INVITE_SCHEME)).toBe(true);
    expect(link.includes("?")).toBe(false);
    expect(isContactInviteUrl(link)).toBe(true);

    const parsed = parseContactInviteLink(link);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.payload.serverDomain).toBe("chat.example.com");
    expect(parsed.payload.mikFingerprint).toBe(computeMikFingerprint(bob.mikPublic));

    const rememberPeerDeliveryKey = vi.fn(async () => true);
    const ensureConversation = vi.fn(async () => ({ id: "conv:" + bob.userId }));
    const accepted = await acceptContactInvite(link, {
      localUserId: "alice-1",
      peerDirectory: bob.peerDirectory,
      deviceListStore: bob.deviceListStore,
      now: () => NOW + 1_000,
      rememberPeerDeliveryKey,
      ensureConversation,
    });
    expect(accepted.ok).toBe(true);
    expect(rememberPeerDeliveryKey).toHaveBeenCalledWith("dev-bob-1", bobDk, NOW);
    expect(ensureConversation).toHaveBeenCalledWith({
      userId: bob.userId,
      serverDomain: "chat.example.com",
      primaryDeviceId: "dev-bob-1",
    });
  });

  it("strictly rejects query strings containing dk so keys never hit server logs", () => {
    expect(parseContactInviteLink("gdotchat://contact?dk=AAAA&userId=bob#frag")).toEqual({
      ok: false,
      reason: "query_forbidden",
    });
    expect(setPendingContactInvite("gdotchat://contact?dk=AAAA")).toBe(false);
    expect(hasPendingContactInvite()).toBe(false);
  });

  it("rejects expired, future-dated, tampered, MIK-mismatched, inactive-device, and self invites", async () => {
    const bob = makeAccount("bob-2222-4222-8222-000000000002", ["dev-active"]);
    const dk = bytesToBase64(generateDeliveryAccessKey());
    const valid = createSignedContactInvite({
      userId: bob.userId,
      serverDomain: "example.com",
      devices: [{ deviceId: "dev-active", dk }],
      mikPublic: bob.mikPublic,
      uskSeed: bob.uskSeed,
      issuedAt: NOW,
      ttlMs: 60_000,
    });
    const baseDeps = {
      peerDirectory: bob.peerDirectory,
      deviceListStore: bob.deviceListStore,
    };

    // Expired
    expect(await verifyContactInvite(valid, { ...baseDeps, now: () => NOW + 60_000 })).toEqual({
      ok: false,
      reason: "expired",
    });

    // Future-dated
    expect(await verifyContactInvite(valid, { ...baseDeps, now: () => NOW - 10 * 60_000 })).toEqual({
      ok: false,
      reason: "not_yet_valid",
    });

    // Tampered dk without re-signing
    const tampered: ContactInvitePayloadV1 = {
      ...valid,
      devices: [{ deviceId: "dev-active", dk: bytesToBase64(generateDeliveryAccessKey()) }],
    };
    const tamperedLink = encodeContactInviteLink(tampered);
    expect(
      await acceptContactInvite(tamperedLink, {
        ...baseDeps,
        now: () => NOW + 1_000,
        rememberPeerDeliveryKey: vi.fn(async () => true),
      }),
    ).toEqual({ ok: false, reason: "invalid_signature" });

    // Tampered MIK fingerprint
    const badMik: ContactInvitePayloadV1 = { ...valid, mikFingerprint: "0".repeat(64) };
    expect(await verifyContactInvite(badMik, { ...baseDeps, now: () => NOW + 1_000 })).toEqual({
      ok: false,
      reason: "mik_mismatch",
    });

    // Inactive / unlisted device
    const badDev = createSignedContactInvite({
      userId: bob.userId,
      serverDomain: "example.com",
      devices: [{ deviceId: "dev-revoked", dk }],
      mikPublic: bob.mikPublic,
      uskSeed: bob.uskSeed,
      issuedAt: NOW,
      ttlMs: 60_000,
    });
    expect(await verifyContactInvite(badDev, { ...baseDeps, now: () => NOW + 1_000 })).toEqual({
      ok: false,
      reason: "device_not_active",
    });

    // Self-invite
    expect(
      await acceptContactInvite(valid, {
        ...baseDeps,
        localUserId: bob.userId,
        now: () => NOW + 1_000,
        rememberPeerDeliveryKey: vi.fn(async () => true),
      }),
    ).toEqual({ ok: false, reason: "self_invite" });

    // TTL too long
    const rawObj = JSON.parse(bytesToText(base64UrlToBytes(encodeContactInviteLink(valid).split("#")[1]!)));
    rawObj.expiresAt = rawObj.issuedAt + MAX_CONTACT_INVITE_TTL_MS + 1;
    const tooLongTtl = CONTACT_INVITE_SCHEME + bytesToBase64Url(textToBytes(JSON.stringify(rawObj)));
    expect(parseContactInviteLink(tooLongTtl)).toEqual({ ok: false, reason: "ttl_too_long" });
  });

  it("builds a multi-device invite via getOwnDevicesDeliveryKeys and scanner stores all active devices", async () => {
    const bob = makeAccount("bob-4444-4444-8444-000000000004", ["dev-primary", "dev-tablet"]);
    const bobStore = new InMemorySealedSenderStore();
    const bobSealed = new SealedSenderService({
      api: {} as SealedSenderApi,
      store: bobStore,
      getServerConfig: () => null,
      getLocalIdentity: async () => null,
      lookupVerifiedDevice: async () => null,
    });
    const dkPrimary = await bobSealed.getOwnDeliveryKeyBase64();
    const dkTablet = bytesToBase64(generateDeliveryAccessKey());
    await bobSealed.rememberPeerDeliveryKey("dev-tablet", dkTablet, NOW);
    await bobSealed.rememberPeerDeliveryKey("dev-revoked", bytesToBase64(generateDeliveryAccessKey()), NOW);

    const devices = await bobSealed.getOwnDevicesDeliveryKeys(
      ["dev-primary", "dev-tablet"],
      "dev-primary",
    );
    expect(devices).toEqual([
      { deviceId: "dev-primary", dk: dkPrimary },
      { deviceId: "dev-tablet", dk: dkTablet },
    ]);

    const link = encodeContactInviteLink(
      createSignedContactInvite({
        userId: bob.userId,
        serverDomain: "chat.example.com",
        devices,
        mikPublic: bob.mikPublic,
        uskSeed: bob.uskSeed,
        issuedAt: NOW,
      }),
    );

    const aliceStore = new InMemorySealedSenderStore();
    const aliceSealed = new SealedSenderService({
      api: {} as SealedSenderApi,
      store: aliceStore,
      getServerConfig: () => null,
      getLocalIdentity: async () => null,
      lookupVerifiedDevice: async () => null,
    });
    const accepted = await acceptContactInvite(link, {
      localUserId: "alice-multi",
      peerDirectory: bob.peerDirectory,
      deviceListStore: bob.deviceListStore,
      now: () => NOW + 1_000,
      rememberPeerDeliveryKey: (id, dk, at) => aliceSealed.rememberPeerDeliveryKey(id, dk, at),
    });
    expect(accepted.ok).toBe(true);
    if (accepted.ok) expect(accepted.storedDevices).toBe(2);
    expect(await aliceSealed.getPeerDeliveryKey("dev-primary")).toBe(dkPrimary);
    expect(await aliceSealed.getPeerDeliveryKey("dev-tablet")).toBe(dkTablet);
    expect(await aliceSealed.getPeerDeliveryKey("dev-revoked")).toBeNull();
  });

  it("holds and consumes valid incoming invite links in memory only", () => {
    const bob = makeAccount("bob-3333-4333-8333-000000000003", ["dev-1"]);
    const link = encodeContactInviteLink(
      createSignedContactInvite({
        userId: bob.userId,
        devices: [{ deviceId: "dev-1", dk: bytesToBase64(generateDeliveryAccessKey()) }],
        mikPublic: bob.mikPublic,
        uskSeed: bob.uskSeed,
        issuedAt: NOW,
      }),
    );
    expect(setPendingContactInvite(link)).toBe(true);
    expect(hasPendingContactInvite()).toBe(true);
    expect(consumePendingContactInvite()).toBe(link);
    expect(hasPendingContactInvite()).toBe(false);
    expect(consumePendingContactInvite()).toBeNull();
  });

  it("FEAT-49: rejects UUID serverId values as serverDomain in normalizeServerDomain, QR builder, parser, and parseServerInfo", () => {
    const serverUuid = "550e8400-e29b-41d4-a716-446655440000";
    expect(normalizeServerDomain(serverUuid)).toBeNull();
    expect(normalizeServerDomain("chat.example.org")).toBe("chat.example.org");
    expect(normalizeServerDomain("localhost:5066")).toBe("localhost:5066");

    const alice = makeAccount("alice-4444-4444-8444-000000000004", ["dev-1"]);
    const built = createSignedContactInvite({
      userId: alice.userId,
      serverDomain: serverUuid,
      devices: [{ deviceId: "dev-1", dk: bytesToBase64(generateDeliveryAccessKey()) }],
      mikPublic: alice.mikPublic,
      uskSeed: alice.uskSeed,
      issuedAt: NOW,
    });
    expect(built.serverDomain).toBe("");

    const forged = encodeContactInviteLink({ ...built, serverDomain: serverUuid });
    expect(parseContactInviteLink(forged)).toEqual({ ok: false, reason: "invalid_format" });

    const baseInfo = {
      serverId: serverUuid,
      name: "Test Server",
      minClientVersion: null,
      ktPublicKey: null,
      loginOrigin: "gdot-chat",
      pinRotations: [],
      caPins: [],
    };
    expect(parseServerInfo({ ...baseInfo, serverDomain: "FED.Example.ORG" }).serverDomain).toBe("fed.example.org");
    expect(parseServerInfo({ ...baseInfo, serverDomain: serverUuid }).serverDomain).toBeNull();
    expect(parseServerInfo({ ...baseInfo, serverDomain: null }).serverDomain).toBeNull();
  });
});
