/**
 * Milestones 1 + 2 (responsiveness): optimistic sends, live message-change events, no SignalR
 * teardown around sends / receipts, receipts off the inbox loop, pulls deferred (never dropped)
 * while a user send is on the wire. 1:1 and group parity. Every test builds its own fixtures.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { bytesToBase64 } from "@/lib/crypto/encoding";
import { MemoryEnvelopeAttemptStore } from "@/lib/db/envelope-attempt-store";
import { MemoryEnvelopeQuarantineStore } from "@/lib/db/envelope-quarantine-store";
import { MemoryGroupStore } from "@/lib/db/group-store";
import { MemoryOutboxStore } from "@/lib/db/outbox-store";
import { MemoryPendingReceiptStore } from "@/lib/db/pending-receipt-store";
import { parseSignalPlaintext, serializeTextPayload } from "@/lib/protocol/payload";
import { appLockStore } from "@/lib/session/app-lock-store";
import { isSendNotQueued } from "@/lib/session/send-errors";
import { SyncService } from "@/lib/session/sync-service";
import {
  MemoryConversationStore,
  MemoryIdentityStore,
  MemoryMessageStore,
  MemoryReactionStore,
  MemorySessionStore,
} from "@/lib/test/memory-stores";

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

/** Messages API whose sends wait until the test releases them (one gate per send, in order). */
function gatedMessagesApi() {
  const gates: Deferred<void>[] = [];
  const sent: { ciphertextBase64: string; at: number }[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let gated = true;
  const pending: unknown[][] = [];
  const api = {
    abortBackground: vi.fn(async () => undefined),
    send: vi.fn(async (req: { ciphertextBase64: string }) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (gated) {
          const g = deferred<void>();
          gates.push(g);
          await g.promise;
        }
        sent.push({ ciphertextBase64: req.ciphertextBase64, at: sent.length });
        return { envelopeId: crypto.randomUUID() };
      } finally {
        inFlight--;
      }
    }),
    getPending: vi.fn(async () => (pending.shift() ?? []) as never[]),
    ack: vi.fn(async () => undefined),
  };
  return {
    api,
    sent,
    gates,
    queuePending: (envs: unknown[]) => pending.push(envs),
    openGates: () => {
      gated = false;
      for (const g of gates.splice(0)) g.resolve();
    },
    get inFlight() {
      return inFlight;
    },
    get maxInFlight() {
      return maxInFlight;
    },
  };
}

function signalrSpy() {
  return {
    runWithTransportPaused: vi.fn(async <T>(fn: () => Promise<T>) => fn()),
    disconnect: vi.fn(async () => undefined),
    connect: vi.fn(async () => undefined),
    reconnect: vi.fn(async () => undefined),
    isConnected: () => true,
    setPreKeysLowHandler: () => undefined,
    setSessionResetHandler: () => undefined,
    setEnvelopeHandler: () => undefined,
    setConnectionHandler: () => undefined,
    setGroupMembershipChangedHandler: () => undefined,
  };
}

function harness(opts?: { groupSend?: (groupId: string, plaintext: string) => Promise<{ envelopeIds: string[] }>; receiptSend?: "gated-forever" }) {
  let now = 20_000_000;
  const clock = () => ++now; // strictly increasing: tap order = createdAt order
  const messageStore = new MemoryMessageStore();
  const conversationStore = new MemoryConversationStore();
  const identityStore = new MemoryIdentityStore();
  const outboxStore = new MemoryOutboxStore();
  const pendingReceiptStore = new MemoryPendingReceiptStore();
  const groupStore = new MemoryGroupStore();
  const http = gatedMessagesApi();
  const signalr = signalrSpy();
  const peerUserId = crypto.randomUUID();
  const peerDeviceId = crypto.randomUUID();
  const conversationId = crypto.randomUUID();
  const groupId = crypto.randomUUID();
  const localUserId = crypto.randomUUID();
  const localDeviceId = crypto.randomUUID();
  const encrypted: string[] = [];
  const receiptGate = deferred<void>();
  identityStore.local = {
    userId: localUserId,
    deviceId: localDeviceId,
    username: `me_${localUserId.slice(0, 6)}`,
    registrationId: 1,
    identityKeyPublic: new Uint8Array(32),
  };
  conversationStore.conversations.set(conversationId, {
    id: conversationId,
    peerUserId,
    peerUsername: `peer_${peerUserId.slice(0, 6)}`,
    peerDeviceId,
    lastMessagePreview: "",
    lastMessageAt: 0,
    unreadCount: 0,
  });
  const inbox = new Map<string, string>(); // ciphertext key → serialized plaintext
  let seq = 0;
  const signalService = {
    encryptOutgoing: async (_u: string, _d: string, plaintext: string) => {
      encrypted.push(plaintext);
      if (opts?.receiptSend === "gated-forever" && parseSignalPlaintext(plaintext).kind === "receipt") {
        await receiptGate.promise;
      }
      return {
        recipientUserId: peerUserId,
        recipientDeviceId: peerDeviceId,
        messageType: 2,
        ciphertextBase64: Buffer.from(plaintext).toString("base64"),
      };
    },
    decryptIncoming: async (_u: string, _d: string, _t: number, ciphertext: Uint8Array) => {
      const hit = inbox.get(Array.from(ciphertext).join(","));
      if (!hit) throw new Error("unknown test ciphertext");
      return hit;
    },
    getIdentityTrust: async () => ({ keyChanged: false, verified: false, hasRemote: true }),
    replenishLocalPreKeysIfNeeded: async () => undefined,
  };
  const groupSend = vi.fn(
    opts?.groupSend ?? (async () => ({ envelopeIds: [crypto.randomUUID()] })),
  );
  const sync = new SyncService(
    http.api as never,
    signalr as never,
    signalService as never,
    messageStore,
    conversationStore,
    identityStore,
    {
      getAccessToken: async () => "tok",
      getDeviceId: async () => localDeviceId,
      getUserId: () => localUserId,
      clearSessionExpired: async () => undefined,
    } as never,
    new MemoryReactionStore(),
    null,
    {
      quarantineStore: new MemoryEnvelopeQuarantineStore(),
      attemptStore: new MemoryEnvelopeAttemptStore(),
      sessionResetApi: { request: async () => undefined } as never,
      sessionStore: new MemorySessionStore(),
      outboxStore,
      pendingReceiptStore,
      clock,
      groupStore,
      groupSenderKeyService: {
        setLocalIdentity: () => undefined,
        encryptAndSendGroupText: groupSend,
        encryptAndSendGroupPlaintext: groupSend,
        catchUpForLinkedDevice: async () => undefined,
        catchUpMissing: async () => ({ shared: 0, requested: 0 }),
        handleMembershipChanged: async () => undefined,
        tryDecryptGroupCiphertext: async () => "failed" as const,
        ingestControlPlaintext: async () => false,
      } as never,
    },
  );
  const changes: (readonly string[] | null)[] = [];
  sync.onMessagesChanged((ids) => changes.push(ids));
  const incomingEnvelope = (text: string) => {
    const clientId = crypto.randomUUID();
    seq++;
    const bytes = new Uint8Array([9, (seq >> 16) & 255, (seq >> 8) & 255, seq & 255]);
    inbox.set(Array.from(bytes).join(","), serializeTextPayload(text, clientId));
    return {
      clientId,
      env: {
        id: crypto.randomUUID(),
        senderUserId: peerUserId,
        senderDeviceId: peerDeviceId,
        recipientDeviceId: localDeviceId,
        messageType: 3,
        ciphertextBase64: bytesToBase64(bytes),
        createdAt: new Date(now).toISOString(),
      },
    };
  };
  return {
    sync,
    http,
    signalr,
    messageStore,
    groupStore,
    pendingReceiptStore,
    groupSend,
    encrypted,
    changes,
    conversationId,
    groupId,
    localUserId,
    receiptGate,
    incomingEnvelope,
    async addGroup() {
      await groupStore.upsertGroup({
        id: groupId,
        encryptedMetadata: null,
        createdByUserId: localUserId,
        myRole: "admin",
        lastMessagePreview: "",
        lastMessageAt: 0,
        unreadCount: 0,
        createdAt: now,
      });
    },
    rows: async (cid: string) => messageStore.listByConversation(cid, 100),
  };
}

beforeEach(() => {
  appLockStore.unlock();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("optimistic send — 1:1", () => {
  it("stores the pending row and emits a change before the network send finishes", async () => {
    const h = harness();
    const text = `hi-${crypto.randomUUID()}`;
    const queued = await h.sync.enqueueOutgoing(h.conversationId, text);

    const rows = await h.rows(h.conversationId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: queued.localMessageId, plaintext: text, status: "pending" });
    expect(h.changes).toContainEqual([h.conversationId]);
    expect(h.http.sent).toHaveLength(0);

    await vi.waitFor(() => expect(h.http.gates.length).toBe(1));
    h.http.openGates();
    await queued.delivered;
    expect((await h.rows(h.conversationId))[0]?.status).toBe("sent");
  });

  it("rapid consecutive sends are stored at once in tap order and go out one at a time, in order", async () => {
    const h = harness();
    const texts = [0, 1, 2, 3].map((i) => `burst-${i}-${crypto.randomUUID()}`);
    const queued = await Promise.all(texts.map((t) => h.sync.enqueueOutgoing(h.conversationId, t)));

    const rows = await h.rows(h.conversationId);
    expect(rows.map((r) => r.plaintext)).toEqual(texts);
    expect(rows.every((r) => r.status === "pending")).toBe(true);
    expect(new Set(queued.map((q) => q.localMessageId)).size).toBe(texts.length);

    // Release one gate at a time: never two sends on the wire, and wire order = tap order.
    for (let i = 0; i < texts.length; i++) {
      await vi.waitFor(() => expect(h.http.gates.length).toBe(1));
      h.http.gates.shift()!.resolve();
      await queued[i]!.delivered;
    }
    expect(h.http.maxInFlight).toBe(1);
    const wire = h.http.sent.map((s) => parseSignalPlaintext(Buffer.from(s.ciphertextBase64, "base64").toString()));
    expect(wire.map((p) => (p.kind === "text" ? p.payload.text : null))).toEqual(texts);
    expect((await h.rows(h.conversationId)).map((r) => r.status)).toEqual(texts.map(() => "sent"));
  });

  it("a failed delivery marks the row failed (bubble shows it) and rejects `delivered`", async () => {
    const h = harness();
    h.http.api.send.mockImplementationOnce(async () => {
      throw new Error("network down");
    });
    const queued = await h.sync.enqueueOutgoing(h.conversationId, "will-fail");
    const err = await queued.delivered.catch((e: unknown) => e);
    expect((err as Error).message).toBe("network down");
    expect(isSendNotQueued(err)).toBe(false);
    expect((await h.rows(h.conversationId))[0]?.status).toBe("failed");
    // sendOutgoing (await-delivery API) still rejects the same way.
    h.http.api.send.mockImplementationOnce(async () => {
      throw new Error("still down");
    });
    await expect(h.sync.sendOutgoing(h.conversationId, "x")).rejects.toThrow("still down");
  });

  it("nothing stored → the error is flagged not-queued (the screen restores the draft)", async () => {
    const h = harness();
    const err = await h.sync.enqueueOutgoing(crypto.randomUUID(), "orphan").catch((e: unknown) => e);
    expect(isSendNotQueued(err)).toBe(true);
    expect(h.messageStore.messages.size).toBe(0);
  });
});

describe("optimistic send — group parity", () => {
  it("stores the pending group row and emits before the sender-key fan-out finishes", async () => {
    const gate = deferred<void>();
    const h = harness({
      groupSend: async () => {
        await gate.promise;
        return { envelopeIds: [crypto.randomUUID()] };
      },
    });
    await h.addGroup();
    const queued = await h.sync.enqueueGroupOutgoing(h.groupId, "hello group");
    const rows = await h.rows(h.groupId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("pending");
    expect(h.changes).toContainEqual([h.groupId]);
    gate.resolve();
    await queued.delivered;
    expect((await h.rows(h.groupId))[0]?.status).toBe("sent");
  });

  it("rapid group sends are stored in tap order and fanned out sequentially in order", async () => {
    const gates: Deferred<void>[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const order: string[] = [];
    const h = harness({
      groupSend: async (_g, plaintext) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const g = deferred<void>();
        gates.push(g);
        await g.promise;
        const p = parseSignalPlaintext(plaintext);
        order.push(p.kind === "text" ? p.payload.text : "?");
        inFlight--;
        return { envelopeIds: [crypto.randomUUID()] };
      },
    });
    await h.addGroup();
    const texts = [0, 1, 2].map((i) => `g-${i}-${crypto.randomUUID()}`);
    const queued = await Promise.all(texts.map((t) => h.sync.enqueueGroupOutgoing(h.groupId, t)));
    expect((await h.rows(h.groupId)).map((r) => r.plaintext)).toEqual(texts);
    for (let i = 0; i < texts.length; i++) {
      await vi.waitFor(() => expect(gates.length).toBe(1));
      gates.shift()!.resolve();
      await queued[i]!.delivered;
    }
    expect(maxInFlight).toBe(1);
    expect(order).toEqual(texts);
  });

  it("a failed group delivery marks the row failed; an unknown group is not queued", async () => {
    const h = harness({
      groupSend: async () => {
        throw new Error("relay down");
      },
    });
    await h.addGroup();
    const queued = await h.sync.enqueueGroupOutgoing(h.groupId, "nope");
    await expect(queued.delivered).rejects.toThrow("relay down");
    expect((await h.rows(h.groupId))[0]?.status).toBe("failed");
    const err = await h.sync.enqueueGroupOutgoing(crypto.randomUUID(), "x").catch((e: unknown) => e);
    expect(isSendNotQueued(err)).toBe(true);
  });
});

describe("live message-change events", () => {
  it("send, status update and incoming messages are reported for the right chat", async () => {
    const h = harness();
    h.http.openGates();
    await h.sync.sendOutgoing(h.conversationId, "one");
    // insert + server id + status → at least three scoped events, never a foreign chat.
    expect(h.changes.filter((c) => c?.[0] === h.conversationId).length).toBeGreaterThanOrEqual(3);

    h.changes.length = 0;
    const { env } = h.incomingEnvelope("incoming-1");
    h.http.queuePending([env]);
    await h.sync.pullPending();
    expect(h.changes).toContainEqual([h.conversationId]);
    expect((await h.rows(h.conversationId)).some((r) => r.plaintext === "incoming-1")).toBe(true);
  });

  it("several listeners, unsubscribe, and a throwing listener never break the writer", async () => {
    const h = harness();
    h.http.openGates();
    const a: unknown[] = [];
    const offA = h.sync.onMessagesChanged((ids) => a.push(ids));
    const offBad = h.sync.onMessagesChanged(() => {
      throw new Error("bad screen");
    });
    await h.sync.sendOutgoing(h.conversationId, "x");
    expect(a.length).toBeGreaterThan(0);
    offA();
    offBad();
    const before = a.length;
    await h.sync.sendOutgoing(h.conversationId, "y");
    expect(a.length).toBe(before);
  });
});

describe("SignalR is never torn down for sends or receipts", () => {
  it("1:1 send, group send, incoming message + its receipt: no disconnect / reconnect", async () => {
    const h = harness();
    await h.addGroup();
    h.http.openGates();
    await h.sync.sendOutgoing(h.conversationId, "a");
    await h.sync.sendGroupOutgoing(h.groupId, "b");
    const { env } = h.incomingEnvelope("c");
    h.http.queuePending([env]);
    await h.sync.pullPending();
    await h.sync.whenReceiptsFlushed();
    expect(h.encrypted.some((p) => parseSignalPlaintext(p).kind === "receipt")).toBe(true);
    expect(h.signalr.runWithTransportPaused).not.toHaveBeenCalled();
    expect(h.signalr.disconnect).not.toHaveBeenCalled();
    expect(h.signalr.connect).not.toHaveBeenCalled();
    expect(h.signalr.reconnect).not.toHaveBeenCalled();
  });
});

describe("inbox pulls vs sends and receipts", () => {
  it("a pull asked for during a user send is deferred and runs right after it (not dropped)", async () => {
    const h = harness();
    const queued = await h.sync.enqueueOutgoing(h.conversationId, "slow");
    await vi.waitFor(() => expect(h.http.gates.length).toBe(1));
    const { env } = h.incomingEnvelope("arrived-during-send");
    h.http.queuePending([env]);

    await h.sync.pullPending();
    expect(h.http.api.getPending).not.toHaveBeenCalled();

    h.http.openGates();
    await queued.delivered;
    await vi.waitFor(() => expect(h.http.api.getPending).toHaveBeenCalledTimes(1));
    await vi.waitFor(async () =>
      expect((await h.rows(h.conversationId)).some((r) => r.plaintext === "arrived-during-send")).toBe(true),
    );
  });

  it("receipts are queued durably and never block the inbox loop or the next pull", async () => {
    const h = harness({ receiptSend: "gated-forever" });
    h.http.openGates();
    const first = h.incomingEnvelope("m1");
    const second = h.incomingEnvelope("m2");
    h.http.queuePending([first.env, second.env]);
    await h.sync.pullPending();

    // Both envelopes were processed and acked although the first receipt is still on the wire.
    expect(h.http.api.ack).toHaveBeenCalledTimes(2);
    expect((await h.rows(h.conversationId)).filter((r) => r.direction === "incoming")).toHaveLength(2);
    expect(await h.pendingReceiptStore.count()).toBeGreaterThanOrEqual(1);

    // A receipt in flight does not defer or skip the next pull.
    const third = h.incomingEnvelope("m3");
    h.http.queuePending([third.env]);
    await h.sync.pullPending();
    expect(h.http.api.getPending).toHaveBeenCalledTimes(2);
    expect((await h.rows(h.conversationId)).some((r) => r.plaintext === "m3")).toBe(true);

    h.receiptGate.resolve();
    await h.sync.whenReceiptsFlushed();
    await vi.waitFor(async () => expect(await h.pendingReceiptStore.count()).toBe(0));
  });

  it("every message in a pulled batch gets exactly one delivery receipt, none left queued", async () => {
    const h = harness();
    h.http.openGates();
    const envs = [0, 1, 2, 3, 4].map((i) => h.incomingEnvelope(`batch-${i}`).env);
    h.http.queuePending(envs);
    await h.sync.pullPending();
    await h.sync.whenReceiptsFlushed();
    await tick();
    const receipts = h.encrypted
      .map((p) => parseSignalPlaintext(p))
      .filter((p) => p.kind === "receipt");
    const acknowledged = receipts.flatMap((p) => (p.kind === "receipt" ? p.payload.messageIds : []));
    expect(new Set(acknowledged).size).toBe(envs.length);
    expect(acknowledged).toHaveLength(envs.length); // no duplicate receipts
    expect(receipts.length).toBeLessThanOrEqual(envs.length);
    expect(await h.pendingReceiptStore.count()).toBe(0);
  });
});

describe("stop() and background work", () => {
  it("stop() waits for a receipt already on the wire before it resolves", async () => {
    const h = harness({ receiptSend: "gated-forever" });
    h.http.openGates();
    const { env } = h.incomingEnvelope("before-stop");
    h.http.queuePending([env]);
    await h.sync.pullPending();
    await vi.waitFor(() =>
      expect(h.encrypted.some((p) => parseSignalPlaintext(p).kind === "receipt")).toBe(true),
    );

    let stopped = false;
    const stopping = h.sync.stop().then(() => {
      stopped = true;
    });
    await tick();
    expect(stopped).toBe(false); // receipt still in flight
    h.receiptGate.resolve();
    await stopping;
    expect(await h.pendingReceiptStore.count()).toBe(0);

  });

  it("after stop(), a pull deferred behind a user send is not started when the send finishes", async () => {
    const h = harness();
    await h.sync.stop();
    const q = await h.sync.enqueueOutgoing(h.conversationId, "late");
    await vi.waitFor(() => expect(h.http.gates.length).toBe(1));
    await h.sync.pullPending(); // deferred (send on the wire)
    h.http.openGates();
    await q.delivered;
    await tick();
    await tick();
    expect(h.http.api.getPending).not.toHaveBeenCalled();
  });
});
