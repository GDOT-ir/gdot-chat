/**
 * Background receipt queue (milestone 2): enqueue is durable and sends nothing, requestFlush is
 * fire-and-forget and coalesces while a flush runs, whenIdle waits for everything, and a
 * failed send keeps the rows for retry. Every test builds its own store, conversations and ids.
 */
import { describe, expect, it } from "vitest";

import { MemoryPendingReceiptStore } from "@/lib/db/pending-receipt-store";
import type { Conversation } from "@/lib/db/types";
import { parseSignalPlaintext } from "@/lib/protocol/payload";
import { ReceiptRetryService } from "@/lib/session/receipt-retry";

function conv(): Conversation {
  return {
    id: crypto.randomUUID(),
    peerUserId: crypto.randomUUID(),
    peerUsername: `u_${crypto.randomUUID().slice(0, 8)}`,
    peerDeviceId: crypto.randomUUID(),
    lastMessagePreview: "",
    lastMessageAt: 0,
    unreadCount: 0,
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

function setup(opts: { gate?: boolean; fail?: () => boolean; queueMax?: number } = {}) {
  const now = 7_000_000;
  const store = new MemoryPendingReceiptStore();
  const convs = new Map<string, Conversation>();
  const sends: { conversationId: string; ids: string[] }[] = [];
  const gates: ReturnType<typeof deferred>[] = [];
  const svc = new ReceiptRetryService({
    store,
    sendEncrypted: async (c, plaintext) => {
      if (opts.gate) {
        const g = deferred();
        gates.push(g);
        await g.promise;
      }
      if (opts.fail?.()) throw new Error("offline");
      const p = parseSignalPlaintext(plaintext);
      sends.push({ conversationId: c.id, ids: p.kind === "receipt" ? p.payload.messageIds : [] });
    },
    getConversation: async (id) => convs.get(id) ?? null,
    clock: () => now,
    random: () => 0,
    queueMax: opts.queueMax,
  });
  const add = () => {
    const c = conv();
    convs.set(c.id, c);
    return c;
  };
  return { svc, store, sends, gates, add };
}

describe("ReceiptRetryService background queue", () => {
  it("enqueue stores durably (deduped) and sends nothing", async () => {
    const { svc, store, sends, add } = setup();
    const c = add();
    const id = crypto.randomUUID();
    await svc.enqueue(c, [id, id, ""]);
    expect(await store.count()).toBe(1);
    expect(sends).toEqual([]);
    await svc.enqueue(c, []);
    expect(await store.count()).toBe(1);
  });

  it("requestFlush returns immediately; whenIdle resolves once every receipt went out", async () => {
    const { svc, store, sends, add, gates } = setup({ gate: true });
    const c = add();
    const ids = [crypto.randomUUID(), crypto.randomUUID()];
    await svc.enqueue(c, ids);
    const ret = svc.requestFlush();
    expect(ret).toBeUndefined();
    expect(sends).toEqual([]); // still on the wire
    const idle = svc.whenIdle();
    await new Promise((r) => setTimeout(r, 0));
    gates.shift()!.resolve();
    await idle;
    expect(sends).toEqual([{ conversationId: c.id, ids }]);
    expect(await store.count()).toBe(0);
  });

  it("requests during a running flush coalesce into exactly one follow-up flush", async () => {
    const { svc, sends, add, gates } = setup({ gate: true });
    const c1 = add();
    const c2 = add();
    await svc.enqueue(c1, [crypto.randomUUID()]);
    svc.requestFlush();
    await new Promise((r) => setTimeout(r, 0));
    // Three messages arrive while the first receipt is on the wire.
    const later = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    for (const id of later) {
      await svc.enqueue(c2, [id]);
      svc.requestFlush();
    }
    gates.shift()!.resolve();
    await new Promise((r) => setTimeout(r, 0));
    while (gates.length === 0) await new Promise((r) => setTimeout(r, 0));
    expect(gates).toHaveLength(1); // one follow-up, one batch for all three
    gates.shift()!.resolve();
    await svc.whenIdle();
    expect(sends).toHaveLength(2);
    expect(sends[1]).toEqual({ conversationId: c2.id, ids: later });
  });

  it("receipts of several chats go out one batch per chat", async () => {
    const { svc, sends, add } = setup();
    const a = add();
    const b = add();
    await svc.enqueue(a, [crypto.randomUUID(), crypto.randomUUID()]);
    await svc.enqueue(b, [crypto.randomUUID()]);
    svc.requestFlush();
    await svc.whenIdle();
    expect(sends.map((s) => s.conversationId).sort()).toEqual([a.id, b.id].sort());
  });

  it("a failed background send keeps the rows (retried later), never throws to the caller", async () => {
    let fail = true;
    const { svc, store, add } = setup({ fail: () => fail });
    const c = add();
    await svc.enqueue(c, [crypto.randomUUID()]);
    expect(() => svc.requestFlush()).not.toThrow();
    await svc.whenIdle();
    expect(await store.count()).toBe(1);
    fail = false;
  });

  it("the queue is trimmed to queueMax on enqueue", async () => {
    const { svc, store, add } = setup({ queueMax: 3 });
    const c = add();
    await svc.enqueue(c, Array.from({ length: 6 }, () => crypto.randomUUID()));
    expect(await store.count()).toBeLessThanOrEqual(3);
  });
});
