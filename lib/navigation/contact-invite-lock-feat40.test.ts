/**
 * FEAT-40: Isolated unit/security tests covering:
 *  - Contact QR invite link tampered signature, foreign-account MIK mismatch, expired TTL,
 *    and revoked/missing device rejection (zero stored keys on every rejection).
 *  - Pending contact invite fragment validation & consume-once semantics.
 *  - SafeRouteGate locking & DB-open gating before draining notification tokens.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it, vi } from "vitest";

import { bytesToBase64 } from "@/lib/crypto/encoding";
import type { IDeviceListStore, StoredDeviceList } from "@/lib/identity/device-list-store";
import {
  acceptContactInvite,
  createSignedContactInvite,
  encodeContactInviteLink,
  parseContactInviteLink,
} from "@/lib/identity/contact-qr";
import {
  consumePendingContactInvite,
  hasPendingContactInvite,
  setPendingContactInvite,
} from "@/lib/navigation/pending-contact-invite";
import { SafeRouteGate } from "@/lib/navigation/safe-route-gate";

function makeAccount(userId: string, deviceIds: string[]) {
  const mikSeed = new Uint8Array(32).fill(userId.charCodeAt(5) || 11);
  const uskSeed = new Uint8Array(32).fill((userId.charCodeAt(5) || 11) + 17);
  const mikPublic = ed25519.getPublicKey(mikSeed);
  const uskPublic = ed25519.getPublicKey(uskSeed);
  const dk = bytesToBase64(new Uint8Array(16).fill(7));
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
    version: 2,
    fetchedAt: 1_700_000_000_000,
  } as unknown as StoredDeviceList;

  const deviceListStore: Pick<IDeviceListStore, "latest"> = {
    latest: async () => stored,
  };
  const peerDirectory = {
    verifiedDevices: async (uid: string) => ({
      userId: uid,
      devices: deviceIds.map((deviceId) => ({ deviceId })),
      blocked: null,
      version: 2,
    }),
  };
  return { userId, deviceIds, mikPublic, uskSeed, dk, deviceListStore, peerDirectory };
}

describe("FEAT-40: Contact QR tamper/foreign-account & deep-link lock gating", () => {
  it("rejects tampered signature, foreign-account MIK, expired TTL, and revoked device without storing dk", async () => {
    const bob = makeAccount("user-bob", ["dev-bob-1"]);
    const eve = makeAccount("user-eve", ["dev-eve-1"]);
    const now = Date.now();

    const validPayload = createSignedContactInvite({
      userId: bob.userId,
      serverDomain: "",
      mikPublic: bob.mikPublic,
      uskSeed: bob.uskSeed,
      devices: [{ deviceId: "dev-bob-1", dk: bob.dk }],
      issuedAt: now,
    });
    const validLink = encodeContactInviteLink(validPayload);
    expect(parseContactInviteLink(validLink).ok).toBe(true);

    const stored: string[] = [];
    const remember = vi.fn(async (d: string) => {
      stored.push(d);
      return true;
    });

    // Tampered signature rejected.
    const badSig = encodeContactInviteLink({ ...validPayload, sig: bytesToBase64(new Uint8Array(64)) }); // negative-sig-test: tampered contact invite signature rejected
    const badSigRes = await acceptContactInvite(badSig, {
      localUserId: "user-alice",
      peerDirectory: bob.peerDirectory,
      deviceListStore: bob.deviceListStore,
      rememberPeerDeliveryKey: remember,
    });
    expect(badSigRes.ok).toBe(false);
    expect(stored).toHaveLength(0);

    // Foreign account (Eve's device list / MIK presented for Bob's invite) rejected.
    const foreignRes = await acceptContactInvite(validLink, {
      localUserId: "user-alice",
      peerDirectory: eve.peerDirectory,
      deviceListStore: eve.deviceListStore,
      rememberPeerDeliveryKey: remember,
    });
    expect(foreignRes.ok).toBe(false);
    expect(stored).toHaveLength(0);

    // Expired invite rejected.
    const expired = encodeContactInviteLink(
      createSignedContactInvite({
        userId: bob.userId,
        serverDomain: "",
        mikPublic: bob.mikPublic,
        uskSeed: bob.uskSeed,
        devices: [{ deviceId: "dev-bob-1", dk: bob.dk }],
        issuedAt: now - 48 * 60 * 60 * 1000,
        ttlMs: 60 * 60 * 1000,
      }),
    );
    const expiredRes = await acceptContactInvite(expired, {
      localUserId: "user-alice",
      peerDirectory: bob.peerDirectory,
      deviceListStore: bob.deviceListStore,
      rememberPeerDeliveryKey: remember,
    });
    expect(expiredRes.ok).toBe(false);
    expect(stored).toHaveLength(0);

    // Revoked / absent device rejected cleanly without storing any dk.
    const bobNoDevices = makeAccount("user-bob", []);
    const revokedRes = await acceptContactInvite(validLink, {
      localUserId: "user-alice",
      peerDirectory: bobNoDevices.peerDirectory,
      deviceListStore: bobNoDevices.deviceListStore,
      rememberPeerDeliveryKey: remember,
    });
    expect(revokedRes.ok).toBe(false);
    expect(stored).toHaveLength(0);
  });

  it("rejects malformed pending contact invites and consumes valid invites strictly once", () => {
    expect(setPendingContactInvite("https://evil.example/contact#abc")).toBe(false);
    expect(hasPendingContactInvite()).toBe(false);

    const bob = makeAccount("user-bob2", ["dev-bob-2"]);
    const link = encodeContactInviteLink(
      createSignedContactInvite({
        userId: bob.userId,
        serverDomain: "",
        mikPublic: bob.mikPublic,
        uskSeed: bob.uskSeed,
        devices: [{ deviceId: "dev-bob-2", dk: bob.dk }],
        issuedAt: Date.now(),
      }),
    );
    expect(setPendingContactInvite(link)).toBe(true);
    expect(hasPendingContactInvite()).toBe(true);
    expect(consumePendingContactInvite()).toBe(link);
    expect(hasPendingContactInvite()).toBe(false);
    expect(consumePendingContactInvite()).toBeNull();
  });

  it("SafeRouteGate refuses to navigate while locked or DB closed and drains strictly once after unlock", async () => {
    const gate = new SafeRouteGate();
    const navigated: unknown[] = [];
    const validToken = "a".repeat(32);
    expect(gate.enqueueNotificationToken(validToken)).toBe(true);

    const depsLocked = {
      isUnlocked: () => false,
      isDbOpen: () => true,
      routeStore: { consume: vi.fn(async () => ({ kind: "conversation" as const, id: "c1" })) },
      navigate: (href: unknown) => {
        navigated.push(href);
      },
      conversationExists: async () => true,
      groupExists: async () => false,
    };
    await gate.drainIfReady(depsLocked);
    expect(navigated).toHaveLength(0);
    expect(gate.hasPending()).toBe(true);

    await gate.drainIfReady({ ...depsLocked, isUnlocked: () => true, isDbOpen: () => false });
    expect(navigated).toHaveLength(0);

    await gate.drainIfReady({ ...depsLocked, isUnlocked: () => true, isDbOpen: () => true });
    expect(navigated).toHaveLength(1);
    expect(gate.hasPending()).toBe(false);
  });
});
