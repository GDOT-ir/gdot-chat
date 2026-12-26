/**
 * Phase 3 round 1b — HistoryTransferService between two (and three) in-memory phones: the QR + PIN
 * handshake, who may take part (own ACTIVE devices only), forged proofs and signatures, the
 * segment flow with deletion after each confirmation, pause / resume on both sides, cancel with
 * rollback, the disk-space check and QR expiry. The verified device list is replaced by a small
 * registry (the real chain verification has its own suites); signatures are real P-256 DSK keys.
 * Every test builds its own phones, keys and data.
 */
import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CreateHistoryBlobResponse, HistoryBlobsApiLike } from "@/lib/api/history-blobs-api";
import { MemoryGroupReceiptStore } from "@/lib/db/group-receipt-store";
import { MemoryGroupStore } from "@/lib/db/group-store";
import { MemoryHistoryTransferStore } from "@/lib/db/history-transfer-store";
import { MemoryOwnSyncStore } from "@/lib/db/own-sync-store";
import type { LocalMessage } from "@/lib/db/types";
import { DSK_ALIAS, HardwareKeys } from "@/lib/identity/hardware-keys";
import type { OwnIdentity } from "@/lib/identity/own-identity-store";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { HIST_ACCEPT_TYPE, HIST_KEY_TYPE, HIST_QR_TTL_MS, bytesToBase64, parseHistoryQr } from "@/lib/history/history-protocol";
import { HistoryTransferService } from "@/lib/history/history-transfer-service";
import { MemoryDisappearingStore } from "@/lib/session/disappearing/disappearing-store";
import { MemoryAttachmentStore, MemoryConversationStore, MemoryMessageStore, MemoryReactionStore } from "@/lib/test/memory-stores";

// ---- a tiny "account": which devices are ACTIVE and their DSK public keys ----
type Dev = { deviceId: string; dskPublic: Uint8Array; active: boolean };
const registry = new Map<string, Dev>();
vi.mock("@/lib/identity/device-linking", () => ({
  verifiedOwnChain: async (d: { own: OwnIdentity }, opts: { requireActive?: boolean } = {}) => {
    const all = [...registry.values()];
    const me = registry.get(d.own.deviceId);
    if (opts.requireActive !== false && !me?.active) throw new Error("Only an active device can do this.");
    return { chain: [], state: { ok: true, version: 3, devices: all, active: all.filter((x) => x.active), pending: all.filter((x) => !x.active) } };
  },
}));

// ---- a network that delivers own-device control messages (and can hold them back) ----
const services = new Map<string, HistoryTransferService>();
const held = new Set<string>();
const log: { from: string; to: string; t: string }[] = [];
let tamper: ((to: string, plaintext: string) => string) | null = null;

class FakeBlobs {
  blobs = new Map<string, { from: string; to: string; size: number; pieces: Map<number, Uint8Array>; ready: boolean }>();
  creates = 0;
  forDevice(deviceId: string): HistoryBlobsApiLike {
    const psz = 1000;
    return {
      create: async (b): Promise<CreateHistoryBlobResponse> => {
        if (!registry.get(deviceId)?.active || !registry.get(b.recipientDeviceId)?.active || b.recipientDeviceId === deviceId) throw new Error("403");
        const blobId = randomUUID();
        this.creates++;
        this.blobs.set(blobId, { from: deviceId, to: b.recipientDeviceId, size: b.sizeBytes, pieces: new Map(), ready: false });
        return { blobId, chunkSizeBytes: psz, chunkCount: Math.ceil(b.sizeBytes / psz), expiresAt: "" };
      },
      putChunk: async (id, i, bytes) => {
        const x = this.blobs.get(id);
        if (!x || x.from !== deviceId) throw new Error("403");
        x.pieces.set(i, bytes.slice());
      },
      complete: async (id) => {
        const x = this.blobs.get(id);
        if (!x || x.from !== deviceId) throw new Error("403");
        x.ready = true;
      },
      getChunk: async (id, i) => {
        const x = this.blobs.get(id);
        if (!x) throw new Error("404");
        if (x.to !== deviceId) throw new Error("403");
        return x.pieces.get(i)!.slice();
      },
      downloadComplete: async (id) => {
        const x = this.blobs.get(id);
        if (x && x.to !== deviceId) throw new Error("403");
        this.blobs.delete(id);
      },
      delete: async (id) => void this.blobs.delete(id),
    };
  }
}
let blobs: FakeBlobs;
const clock = { offset: 0 };
const now = () => Date.now() + clock.offset;

interface Stores {
  messageStore: MemoryMessageStore;
  conversationStore: MemoryConversationStore;
  groupStore: MemoryGroupStore;
  reactionStore: MemoryReactionStore;
  attachmentStore: MemoryAttachmentStore;
  groupReceiptStore: MemoryGroupReceiptStore;
  ownSyncStore: MemoryOwnSyncStore;
  disappearingStore: MemoryDisappearingStore;
}
interface Phone {
  svc: HistoryTransferService;
  deviceId: string;
  hw: HardwareKeys;
  st: Stores;
  store: MemoryHistoryTransferStore;
  messageStore: MemoryMessageStore;
  imported: string[][];
  pin: string;
}

async function phone(opts: { active?: boolean; pin?: string; free?: number | null; ackTimeoutMs?: number; store?: MemoryHistoryTransferStore; reuse?: Phone } = {}): Promise<Phone> {
  const userId = "user-1";
  const base = opts.reuse;
  const hw = base?.hw ?? new HardwareKeys({ native: null, software: new SoftwareKeyBackend(new MemorySecretStorage()) });
  const deviceId = base?.deviceId ?? randomUUID();
  if (!base) {
    const { publicKey } = await hw.createSigningKey(DSK_ALIAS);
    registry.set(deviceId, { deviceId, dskPublic: publicKey, active: opts.active ?? true });
  }
  const messageStore = base?.messageStore ?? new MemoryMessageStore();
  const st: Stores = base?.st ?? {
    messageStore,
    conversationStore: new MemoryConversationStore(),
    groupStore: new MemoryGroupStore(),
    reactionStore: new MemoryReactionStore(),
    attachmentStore: new MemoryAttachmentStore(),
    groupReceiptStore: new MemoryGroupReceiptStore(),
    ownSyncStore: new MemoryOwnSyncStore(() => messageStore.messages.values()),
    disappearingStore: new MemoryDisappearingStore(),
  };
  const store = opts.store ?? base?.store ?? new MemoryHistoryTransferStore();
  const own = { userId, deviceId, dskAlias: DSK_ALIAS } as OwnIdentity;
  const pin = opts.pin ?? "1357";
  const imported: string[][] = [];
  const svc = new HistoryTransferService({
    ownIdentityStore: { get: async () => own },
    accountsApi: { getDeviceLists: async () => [] },
    hardwareKeys: hw,
    distribute: async ({ recipientDeviceId, plaintext }) => {
      const p = tamper ? tamper(recipientDeviceId, plaintext) : plaintext;
      log.push({ from: deviceId, to: recipientDeviceId, t: (JSON.parse(p) as { t: string }).t });
      if (held.has(recipientDeviceId)) return;
      await services.get(recipientDeviceId)?.handleControl(p, { senderUserId: userId, senderDeviceId: deviceId, channel: "direct" });
    },
    blobs: blobs.forDevice(deviceId),
    store,
    confirmPin: async (p) => {
      if (p !== pin) throw new Error("AUTH_FAILED");
    },
    exportDeps: { ...st, openFile: null },
    importDeps: st,
    now,
    freeDiskBytes: async () => (opts.free === undefined ? null : opts.free),
    onHistoryImported: (ids) => void imported.push(ids),
    chunkBytes: 256,
    chunksPerSegment: 3,
    ackTimeoutMs: opts.ackTimeoutMs ?? 2000,
  });
  services.set(deviceId, svc);
  return { svc, deviceId, hw, st, store, messageStore, imported, pin };
}

async function seed(p: Phone, n: number, peer = randomUUID()) {
  const convId = randomUUID();
  await p.st.conversationStore.upsert({ id: convId, peerUserId: peer, peerUsername: "peer", peerDeviceId: randomUUID(), lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
  const gid = randomUUID();
  await p.st.groupStore.upsertGroup({ id: gid, encryptedMetadata: null, createdByUserId: peer, createdAt: 1, myRole: "member", lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
  await p.st.groupStore.upsertMember({ groupId: gid, userId: peer, username: "peer", role: "admin", joinedAt: 1, leftAt: null });
  const out: LocalMessage[] = [];
  for (let i = 0; i < n; i++) {
    const m: LocalMessage = {
      id: randomUUID(),
      clientId: randomUUID(),
      conversationId: i % 2 ? gid : convId,
      direction: i % 3 ? "incoming" : "outgoing",
      kind: "text",
      plaintext: "message " + i + " " + "x".repeat(i * 13),
      status: i % 3 ? "delivered" : "sent",
      senderDeviceId: randomUUID(),
      senderUserId: peer,
      createdAt: 1000 + i,
    };
    await p.messageStore.insert(m);
    out.push(m);
  }
  return { convId, gid, msgs: out };
}

async function settle() {
  for (let i = 0; i < 6; i++) await Promise.all([...services.values()].map((s) => s.whenIdle()));
}

const clientIds = (p: Phone) => [...p.messageStore.messages.values()].map((m) => m.clientId).sort();

beforeEach(() => {
  registry.clear();
  services.clear();
  held.clear();
  log.length = 0;
  tamper = null;
  clock.offset = 0;
  blobs = new FakeBlobs();
});
afterEach(() => {
  vi.useRealTimers();
});

async function handshake(oldPhone: Phone, newPhone: Phone, mediaMode: "all" | "recent" | "previews" = "all") {
  const text = await newPhone.svc.startReceive();
  await oldPhone.svc.inspectQr(text);
  await oldPhone.svc.approveSend({ pin: oldPhone.pin, mediaMode });
}

describe("chat-history transfer service", () => {
  it("moves every chat to the new phone in several segments; every segment is deleted after its confirmation", async () => {
    const a = await phone();
    const b = await phone();
    const { msgs } = await seed(a, 40);
    await handshake(a, b);
    await settle();
    expect(clientIds(b)).toEqual(msgs.map((m) => m.clientId).sort());
    expect(a.svc.ui.getState()).toMatchObject({ phase: "done", role: "source" });
    expect(b.svc.ui.getState()).toMatchObject({ phase: "done", role: "target", messages: 40 });
    expect(blobs.creates).toBeGreaterThan(2);
    expect(blobs.blobs.size).toBe(0);
    expect(await a.store.list()).toEqual([]);
    expect(await b.store.list()).toEqual([]);
    expect(b.imported).toHaveLength(1);
    const order = log.map((x) => x.t.replace("gdot.own.hist_", "").replace(".v1", ""));
    expect(order.slice(0, 3)).toEqual(["key", "accept", "segment"]);
    expect(order.slice(-2)).toEqual(["done", "result"]);
  });

  it("needs the app PIN; a wrong PIN sends nothing and the scan can be retried", async () => {
    const a = await phone();
    const b = await phone();
    await seed(a, 3);
    const text = await b.svc.startReceive();
    await a.svc.inspectQr(text);
    await expect(a.svc.approveSend({ pin: "0000", mediaMode: "all" })).rejects.toThrow(/AUTH_FAILED/);
    expect(log).toEqual([]);
    await a.svc.approveSend({ pin: a.pin, mediaMode: "all" });
    await settle();
    expect(b.svc.ui.getState().phase).toBe("done");
  });

  it("only own ACTIVE devices: a pending phone can neither show a QR nor be chosen as target", async () => {
    const a = await phone();
    const pending = await phone({ active: false });
    await expect(pending.svc.startReceive()).rejects.toThrow(/active/i);
    const b = await phone();
    const text = await b.svc.startReceive();
    registry.get(b.deviceId)!.active = false; // b became pending / was removed after showing its QR
    await expect(a.svc.inspectQr(text)).rejects.toThrow(/not an active device/);
    // Scanning its own QR is refused too.
    registry.get(b.deviceId)!.active = true;
    await expect(b.svc.inspectQr(text)).rejects.toThrow(/OTHER phone/);
  });

  it("a device that did not scan the QR cannot take part (proof), and its attempt does not burn the QR", async () => {
    const a = await phone();
    const b = await phone();
    const c = await phone(); // another active own device that never saw the QR
    await seed(a, 5);
    const text = await b.svc.startReceive();
    const qr = parseHistoryQr(text);
    const guessed = "gdot-hist:v1:" + qr.transferId + ":" + qr.deviceId + ":" + text.split(":")[4] + ":" + bytesToBase64(new Uint8Array(32).fill(3)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    await c.svc.inspectQr(guessed);
    await c.svc.approveSend({ pin: c.pin, mediaMode: "all" });
    await settle();
    expect(log.filter((x) => x.t === HIST_ACCEPT_TYPE)).toEqual([]);
    expect(b.svc.ui.getState()).toMatchObject({ phase: "showing_qr" });
    expect(b.svc.ui.getState().error).toMatch(/did not scan/);
    // The real phone still works with the same QR.
    await a.svc.inspectQr(text);
    await a.svc.approveSend({ pin: a.pin, mediaMode: "all" });
    await settle();
    expect(b.svc.ui.getState().phase).toBe("done");
    expect(b.messageStore.messages.size).toBe(5);
  });

  it("a forged signature on either side stops the transfer before any history is uploaded", async () => {
    const a = await phone();
    const b = await phone();
    await seed(a, 5);
    tamper = (_to, p) => {
      const m = JSON.parse(p) as { t: string; sig?: string };
      // negative-sig-test: forged accept signature must stop transfer
      if (m.t === HIST_ACCEPT_TYPE) m.sig = bytesToBase64(new Uint8Array(64).fill(1));
      return JSON.stringify(m);
    };
    await handshake(a, b);
    await settle();
    expect(a.svc.ui.getState().phase).toBe("failed");
    expect(blobs.creates).toBe(0);
    expect(await a.store.list()).toEqual([]);

    // Forged sender signature: the receiver never accepts.
    const c = await phone();
    const d = await phone();
    await seed(c, 2);
    log.length = 0;
    tamper = (_to, p) => {
      const m = JSON.parse(p) as { t: string; sig?: string };
      // negative-sig-test: forged sender key signature must prevent receiver accept
      if (m.t === HIST_KEY_TYPE) m.sig = bytesToBase64(new Uint8Array(64).fill(2));
      return JSON.stringify(m);
    };
    await handshake(c, d);
    await settle();
    expect(log.map((x) => x.t)).toEqual([HIST_KEY_TYPE]);
    expect(d.svc.ui.getState().phase).toBe("showing_qr");
  });

  it("ignores history messages that are not from another device of this account over a direct session", async () => {
    await phone();
    const b = await phone();
    await b.svc.startReceive();
    const plaintext = JSON.stringify({ t: HIST_ACCEPT_TYPE, tid: randomUUID(), sig: "AA==" });
    expect(await b.svc.handleControl(plaintext, { senderUserId: "someone-else", senderDeviceId: randomUUID(), channel: "direct" })).toBe(true);
    expect(await b.svc.handleControl(plaintext, { senderUserId: "user-1", senderDeviceId: randomUUID(), channel: "group" as "direct" })).toBe(true);
    expect(await b.svc.handleControl("just a chat message", { senderUserId: "user-1", senderDeviceId: randomUUID(), channel: "direct" })).toBe(false);
    await settle();
    expect(log).toEqual([]);
    expect(b.svc.ui.getState().phase).toBe("showing_qr");
  });

  it("a lost accept leaves the sender waiting; cancelling on the old phone clears both phones", async () => {
    const a = await phone();
    const b = await phone();
    await seed(a, 5);
    held.add(a.deviceId);
    await handshake(a, b);
    await settle();
    expect(a.svc.ui.getState().phase).toBe("waiting");
    expect(b.svc.ui.getState().phase).toBe("receiving");
    held.clear();
    await a.svc.cancel();
    await settle();
    expect(a.svc.ui.getState().phase).toBe("cancelled");
    expect(b.svc.ui.getState().phase).toBe("cancelled");
    expect(await a.store.list()).toEqual([]);
    expect(await b.store.list()).toEqual([]);
    expect(blobs.creates).toBe(0);
    expect(b.messageStore.messages.size).toBe(0);
  });

  it("the sender pauses on lost acks and continues after resume(); the receiver restarting resumes too", async () => {
    const a = await phone({ ackTimeoutMs: 150 });
    const b = await phone();
    const { msgs } = await seed(a, 30);
    await handshake(a, b);
    // Let one segment through, then cut the line from the receiver back to the sender.
    let acks = 0;
    tamper = (to, p) => {
      if (to === a.deviceId && (JSON.parse(p) as { t: string }).t.includes("hist_ack") && ++acks >= 2) held.add(a.deviceId);
      return p;
    };
    await settle();
    expect(a.svc.ui.getState().phase).toBe("paused");
    expect(b.svc.ui.getState().phase).toBe("receiving");
    tamper = null;
    held.clear();
    // The receiving app restarts (new service over the same stores) and asks to continue.
    services.delete(b.deviceId);
    const b2 = await phone({ reuse: b });
    await b2.svc.resume();
    await settle();
    expect(a.svc.ui.getState().phase).toBe("done");
    expect(b2.svc.ui.getState().phase).toBe("done");
    expect(clientIds(b2)).toEqual(msgs.map((m) => m.clientId).sort());
    expect(blobs.blobs.size).toBe(0);
  });

  it("cancel on the new phone removes what was imported, deletes pending segments and stops the sender", async () => {
    const a = await phone({ ackTimeoutMs: 500 });
    const b = await phone();
    await seed(a, 40);
    const before = b.messageStore.messages.size;
    let segs = 0;
    tamper = (to, p) => {
      if (to === b.deviceId && (JSON.parse(p) as { t: string }).t.includes("hist_segment") && ++segs >= 3) held.add(b.deviceId);
      return p;
    };
    await handshake(a, b);
    await settle();
    expect(b.messageStore.messages.size).toBeGreaterThan(before);
    tamper = null;
    held.clear();
    await b.svc.cancel();
    await settle();
    expect(b.messageStore.messages.size).toBe(before);
    expect(b.svc.ui.getState().phase).toBe("cancelled");
    expect(a.svc.ui.getState().phase).toBe("cancelled");
    expect(await a.store.list()).toEqual([]);
    expect(await b.store.list()).toEqual([]);
    expect(blobs.blobs.size).toBe(0);
  });

  it("stops before anything is sent when the new phone lacks disk space", async () => {
    const a = await phone();
    const b = await phone({ free: 1024 });
    await seed(a, 5);
    await handshake(a, b);
    await settle();
    expect(b.svc.ui.getState()).toMatchObject({ phase: "failed" });
    expect(a.svc.ui.getState()).toMatchObject({ phase: "failed" });
    expect(blobs.creates).toBe(0);
    expect(await a.store.list()).toEqual([]);
  });

  it("a QR older than 10 minutes cannot be used", async () => {
    const a = await phone();
    const b = await phone();
    await seed(a, 2);
    const text = await b.svc.startReceive();
    await a.svc.inspectQr(text);
    clock.offset = HIST_QR_TTL_MS + 1000;
    await expect(a.svc.approveSend({ pin: a.pin, mediaMode: "all" })).rejects.toThrow(/expired/);
    expect(log).toEqual([]);
  });

  it("stops sending when the new phone is removed from the account mid-transfer", async () => {
    const a = await phone({ ackTimeoutMs: 500 });
    const b = await phone();
    await seed(a, 40);
    let segs = 0;
    tamper = (to, p) => {
      if (to === b.deviceId && (JSON.parse(p) as { t: string }).t.includes("hist_segment") && ++segs === 2) registry.get(b.deviceId)!.active = false;
      return p;
    };
    await handshake(a, b);
    await settle();
    expect(a.svc.ui.getState()).toMatchObject({ phase: "paused" });
    expect(a.svc.ui.getState().error).toMatch(/no longer active|active/);
    expect(blobs.creates).toBeLessThanOrEqual(3);
  });

  it("only one transfer at a time per phone", async () => {
    const a = await phone();
    const b = await phone();
    await b.svc.startReceive();
    await expect(b.svc.startReceive()).rejects.toThrow(/already running/);
    b.svc.stopReceive();
    expect(b.svc.ui.getState().phase).toBe("idle");
    await expect(b.svc.startReceive()).resolves.toMatch(/^gdot-hist:v1:/);
    void a;
  });
});
