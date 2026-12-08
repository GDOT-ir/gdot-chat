/**
 * Step 9: 1:1 fan-out uses only the verified directory. Per-device refusals (gone on the server,
 * gate says no) skip that device; a blocked contact (MIK changed) or no deliverable peer device
 * fails the send; own-device copies are never sent for a message no peer device got.
 * Every test builds its own ids and stores.
 */
import { describe, expect, it } from "vitest";

import { ApiError } from "@/lib/api/api-client";
import { MemoryOutboxStore } from "@/lib/db/outbox-store";
import { MemoryEnvelopeAttemptStore } from "@/lib/db/envelope-attempt-store";
import { MemoryEnvelopeQuarantineStore } from "@/lib/db/envelope-quarantine-store";
import { UnverifiedDeviceError } from "@/lib/identity/peer-directory";
import { SyncService, isSkippableDeviceError } from "@/lib/session/sync-service";
import {
  MemoryConversationStore,
  MemoryIdentityStore,
  MemoryMessageStore,
  MemoryReactionStore,
  MemorySessionStore,
} from "@/lib/test/memory-stores";

type Dir = (userId: string) => Promise<{ deviceId: string }[]>;

function build(opts: { directory: Dir; failSend?: (deviceId: string) => Error | null; failEncrypt?: (deviceId: string) => Error | null }) {
  const me = { user: crypto.randomUUID(), device: crypto.randomUUID(), other: crypto.randomUUID() };
  const peer = { user: crypto.randomUUID(), a: crypto.randomUUID(), b: crypto.randomUUID() };
  const conversationId = crypto.randomUUID();
  const sent: { userId: string; deviceId: string }[] = [];
  const identity = new MemoryIdentityStore();
  identity.local = { userId: me.user, deviceId: me.device, username: "me", registrationId: 1, identityKeyPublic: new Uint8Array(32) };
  const conversations = new MemoryConversationStore();
  conversations.conversations.set(conversationId, {
    id: conversationId,
    peerUserId: peer.user,
    peerUsername: "peer",
    peerDeviceId: peer.a,
    lastMessagePreview: "",
    lastMessageAt: 0,
    unreadCount: 0,
  });
  const sync = new SyncService(
    {
      abortBackground: async () => undefined,
      send: async (req: { recipientUserId: string; recipientDeviceId: string }) => {
        const err = opts.failSend?.(req.recipientDeviceId);
        if (err) throw err;
        sent.push({ userId: req.recipientUserId, deviceId: req.recipientDeviceId });
        return { envelopeId: `env-${req.recipientDeviceId}` };
      },
    } as never,
    {
      runWithTransportPaused: async <T>(fn: () => Promise<T>) => fn(),
      setPreKeysLowHandler: () => undefined,
      setSessionResetHandler: () => undefined,
      setEnvelopeHandler: () => undefined,
      setConnectionHandler: () => undefined,
    } as never,
    {
      encryptOutgoing: async (userId: string, deviceId: string) => {
        const err = opts.failEncrypt?.(deviceId);
        if (err) throw err;
        return { recipientUserId: userId, recipientDeviceId: deviceId, messageType: 2, ciphertextBase64: "AA==" };
      },
      replenishLocalPreKeysIfNeeded: async () => undefined,
    } as never,
    new MemoryMessageStore(),
    conversations,
    identity,
    { getAccessToken: async () => "tok", clearSessionExpired: async () => undefined } as never,
    new MemoryReactionStore(),
    null,
    {
      quarantineStore: new MemoryEnvelopeQuarantineStore(),
      attemptStore: new MemoryEnvelopeAttemptStore(),
      sessionResetApi: { request: async () => undefined } as never,
      sessionStore: new MemorySessionStore(),
      outboxStore: new MemoryOutboxStore(),
      deviceDirectory: { sendableDevices: opts.directory },
    },
  );
  const send = async () => sync.encryptAndPost((await conversations.getById(conversationId))!, "hi");
  return { me, peer, sent, send };
}

describe("verified 1:1 fan-out (step 9)", () => {
  it("sends only to the directory's devices (the conversation's stored device is not added on its own)", async () => {
    let t!: ReturnType<typeof build>;
    t = build({ directory: async (u) => (u === t.me.user ? [{ deviceId: t.me.device }, { deviceId: t.me.other }] : [{ deviceId: t.peer.b }]) });
    const r = await t.send();
    expect(t.sent.map((s) => s.deviceId)).toEqual([t.peer.b, t.me.other]);
    expect(r.envelopeId).toBe(`env-${t.peer.b}`);
  });

  it("puts the conversation's device first when verified (its envelope id is the primary one)", async () => {
    let t!: ReturnType<typeof build>;
    t = build({ directory: async (u) => (u === t.me.user ? [] : [{ deviceId: t.peer.b }, { deviceId: t.peer.a }]) });
    const r = await t.send();
    expect(t.sent.map((s) => s.deviceId)).toEqual([t.peer.a, t.peer.b]);
    expect(r.envelopeId).toBe(`env-${t.peer.a}`);
  });

  it("skips a device that is gone server-side (404) or refused by the gate, delivers to the rest", async () => {
    let t!: ReturnType<typeof build>;
    t = build({
      directory: async (u) => (u === t.me.user ? [{ deviceId: t.me.other }] : [{ deviceId: t.peer.a }, { deviceId: t.peer.b }]),
      failSend: (d) => (d === t.peer.a ? new ApiError("gone", 404) : null),
      failEncrypt: (d) => (d === t.me.other ? new UnverifiedDeviceError(t.me.user, d, "identity_key_mismatch") : null),
    });
    await t.send();
    expect(t.sent.map((s) => s.deviceId)).toEqual([t.peer.b]);
  });

  it("fails when no peer device can receive, and sends no own-device copy then", async () => {
    let t!: ReturnType<typeof build>;
    t = build({
      directory: async (u) => (u === t.me.user ? [{ deviceId: t.me.other }] : [{ deviceId: t.peer.a }]),
      failSend: (d) => (d === t.peer.a ? new ApiError("gone", 410) : null),
    });
    await expect(t.send()).rejects.toMatchObject({ status: 410 });
    expect(t.sent).toEqual([]);
    const empty = build({ directory: async () => [] });
    await expect(empty.send()).rejects.toThrow(/no verified device/);
  });

  it("a blocked contact (MIK changed) fails the send before anything is encrypted", async () => {
    let t!: ReturnType<typeof build>;
    t = build({
      directory: async (u) => {
        if (u === t.peer.user) throw new UnverifiedDeviceError(u, "", "mik_changed");
        return [{ deviceId: t.me.other }];
      },
    });
    await expect(t.send()).rejects.toMatchObject({ reason: "mik_changed" });
    expect(t.sent).toEqual([]);
  });

  it("other errors (network) still fail the send so the outbox retries", async () => {
    let t!: ReturnType<typeof build>;
    t = build({
      directory: async (u) => (u === t.me.user ? [] : [{ deviceId: t.peer.a }]),
      failSend: () => new Error("network request failed"),
    });
    await expect(t.send()).rejects.toThrow(/network/);
    expect(isSkippableDeviceError(new ApiError("x", 500))).toBe(false);
    expect(isSkippableDeviceError(new ApiError("x", 404))).toBe(true);
    expect(isSkippableDeviceError(new UnverifiedDeviceError("u", "d", "withheld"))).toBe(true);
  });
});
