import { describe, expect, it } from "vitest";

import { MemoryMeshRelayStore } from "@/lib/db/mesh-relay-store";
import type { IMessageStore } from "@/lib/db/message-store";
import type { LocalMessage, MessageStatus } from "@/lib/db/types";
import { createMeshEnvelope, encodeMeshEnvelope } from "@/lib/mesh/mesh-envelope";
import { InMemoryMeshFileIO } from "@/lib/mesh/mesh-media-transfer";
import { MeshRelayService } from "@/lib/mesh/mesh-relay-service";
import { MeshEnvelopeFlags } from "@/lib/mesh/mesh-types";
import { SimulatedMeshNetwork } from "@/lib/mesh/simulated-mesh-transport";

const ENCODER = new TextEncoder();

class MemoryMessageStore implements Pick<IMessageStore, "getByClientId" | "insert" | "updateStatus"> {
  readonly rows = new Map<string, LocalMessage>();

  async insert(m: LocalMessage): Promise<void> {
    this.rows.set(m.id, { ...m });
  }

  async getByClientId(clientId: string): Promise<LocalMessage | null> {
    for (const m of this.rows.values()) {
      if (m.clientId === clientId) return { ...m };
    }
    return null;
  }

  async updateStatus(id: string, status: MessageStatus): Promise<void> {
    const hit = this.rows.get(id);
    if (hit) hit.status = status;
  }
}

async function flushAsync(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe("MeshRelayService", () => {
  it("enforces OFF by default, Auto-Fallback server transitions, and Always-On mode", async () => {
    const net = new SimulatedMeshNetwork();
    const transportA = net.registerNode("node-a");
    const store = new MemoryMeshRelayStore();
    const svc = new MeshRelayService({
      transport: transportA,
      store,
      powDifficultyBits: 4,
    });

    await svc.initialize();
    expect(svc.getSettings().enabled).toBe(false);
    expect(svc.isActive()).toBe(false);

    // Enable in default auto_fallback while server is reachable -> still inactive
    await svc.updateSettings({ enabled: true, mode: "auto_fallback" });
    expect(svc.isActive()).toBe(false);

    // Server becomes unreachable -> radios activate automatically
    await svc.onServerReachabilityChanged(false);
    expect(svc.isActive()).toBe(true);

    // Server comes back -> radios turn back off
    await svc.onServerReachabilityChanged(true);
    expect(svc.isActive()).toBe(false);

    // Switch to always_on -> radios stay active even when server is reachable
    await svc.updateSettings({ mode: "always_on" });
    expect(svc.isActive()).toBe(true);

    // Disabling master switch stops radios immediately
    await svc.updateSettings({ enabled: false });
    expect(svc.isActive()).toBe(false);

    await svc.dispose();
  });

  it("delivers 1:1 text over 3-node multi-hop (A -> Relay B -> C) and deduplicates on server recovery", async () => {
    const net = new SimulatedMeshNetwork();
    const tA = net.registerNode("node-a");
    const tB = net.registerNode("node-b");
    const tC = net.registerNode("node-c");
    net.connect("node-a", "node-b", { transports: ["lan"] });
    net.connect("node-b", "node-c", { transports: ["wifi_direct"] });

    const msgStoreC = new MemoryMessageStore();
    const sharedSecret = ENCODER.encode("shared-secret-a-c-32bytes-000001");

    const svcA = new MeshRelayService({
      transport: tA,
      store: new MemoryMeshRelayStore(),
      powDifficultyBits: 4,
    });
    const svcB = new MeshRelayService({
      transport: tB,
      store: new MemoryMeshRelayStore(),
      powDifficultyBits: 4,
    });
    const svcC = new MeshRelayService({
      transport: tC,
      store: new MemoryMeshRelayStore(),
      messageStore: msgStoreC,
      powDifficultyBits: 4,
    });

    svcC.registerRoute({
      conversationId: "conv-ac",
      kind: "direct",
      sharedSecret,
    });

    await Promise.all([svcA.initialize(), svcB.initialize(), svcC.initialize()]);
    await Promise.all([
      svcA.updateSettings({ enabled: true, mode: "always_on" }),
      svcB.updateSettings({ enabled: true, mode: "always_on", relayEnabled: true }),
      svcC.updateSettings({ enabled: true, mode: "always_on" }),
    ]);

    await svcA.sendDirectText({
      conversationId: "conv-ac",
      clientMessageId: "cmid-1",
      senderUserId: "user-a",
      senderDeviceId: "dev-a",
      sharedSecret,
      payloadBytes: ENCODER.encode("Hello over 2-hop mesh!"),
    });

    await flushAsync();

    const received = await msgStoreC.getByClientId("cmid-1");
    expect(received).not.toBeNull();
    expect(received!.plaintext).toBe("Hello over 2-hop mesh!");
    expect(received!.deliveryTransport).toBe("mesh");

    // Relay B stored the relayed packet without being able to decrypt it
    const statsB = await svcB.getStats();
    expect(statsB.relayedTextCount).toBe(1);

    // Server recovery dedupe: pre-insert cmid-2 via server, then send same clientMessageId over mesh
    await msgStoreC.insert({
      id: "srv-cmid-2",
      clientId: "cmid-2",
      conversationId: "conv-ac",
      direction: "incoming",
      kind: "text",
      plaintext: "Already delivered by server",
      status: "delivered",
      senderDeviceId: "dev-a",
      createdAt: Date.now(),
      deliveryTransport: "server",
    });

    await svcA.sendDirectText({
      conversationId: "conv-ac",
      clientMessageId: "cmid-2",
      senderUserId: "user-a",
      senderDeviceId: "dev-a",
      sharedSecret,
      payloadBytes: ENCODER.encode("Duplicate over mesh"),
    });
    await flushAsync();

    expect(msgStoreC.rows.size).toBe(2);
    expect((await msgStoreC.getByClientId("cmid-2"))!.deliveryTransport).toBe("server");

    await Promise.all([svcA.dispose(), svcB.dispose(), svcC.dispose()]);
  });

  it("delivers group text across multiple members (1:1 / group parity)", async () => {
    const net = new SimulatedMeshNetwork();
    const tA = net.registerNode("node-a");
    const tB = net.registerNode("node-b");
    const tC = net.registerNode("node-c");
    net.connect("node-a", "node-b", { transports: ["lan"] });
    net.connect("node-b", "node-c", { transports: ["lan"] });

    const groupSecret = ENCODER.encode("group-secret-xyz-32bytes-0000002");
    const msgB = new MemoryMessageStore();
    const msgC = new MemoryMessageStore();

    const svcA = new MeshRelayService({ transport: tA, store: new MemoryMeshRelayStore(), powDifficultyBits: 4 });
    const svcB = new MeshRelayService({ transport: tB, store: new MemoryMeshRelayStore(), messageStore: msgB, powDifficultyBits: 4 });
    const svcC = new MeshRelayService({ transport: tC, store: new MemoryMeshRelayStore(), messageStore: msgC, powDifficultyBits: 4 });

    svcB.registerRoute({ conversationId: "grp-1", kind: "group", sharedSecret: groupSecret });
    svcC.registerRoute({ conversationId: "grp-1", kind: "group", sharedSecret: groupSecret });

    await Promise.all([svcA.initialize(), svcB.initialize(), svcC.initialize()]);
    await Promise.all([
      svcA.updateSettings({ enabled: true, mode: "always_on" }),
      svcB.updateSettings({ enabled: true, mode: "always_on" }),
      svcC.updateSettings({ enabled: true, mode: "always_on" }),
    ]);

    await svcA.sendGroupText({
      groupId: "grp-1",
      clientMessageId: "grp-cmid-1",
      senderUserId: "user-a",
      senderDeviceId: "dev-a",
      sharedSecret: groupSecret,
      payloadBytes: ENCODER.encode("Group update over mesh"),
    });
    await flushAsync();

    expect((await msgB.getByClientId("grp-cmid-1"))?.plaintext).toBe("Group update over mesh");
    expect((await msgB.getByClientId("grp-cmid-1"))?.deliveryTransport).toBe("mesh");
    expect((await msgC.getByClientId("grp-cmid-1"))?.plaintext).toBe("Group update over mesh");
    expect((await msgC.getByClientId("grp-cmid-1"))?.deliveryTransport).toBe("mesh");

    await Promise.all([svcA.dispose(), svcB.dispose(), svcC.dispose()]);
  });

  it("prompts BLE media speed-up, upgrades to Classic BT on pair, and streams SHA-256 verified media", async () => {
    const net = new SimulatedMeshNetwork();
    const tA = net.registerNode("node-a");
    const tB = net.registerNode("node-b");
    net.connect("node-a", "node-b", { transports: ["ble"], pairedClassicBt: false });

    const fileIOA = new InMemoryMeshFileIO();
    const fileIOB = new InMemoryMeshFileIO();
    const rawMedia = new Uint8Array(150_000);
    for (let i = 0; i < rawMedia.length; i++) rawMedia[i] = (i * 31) & 0xff;
    await fileIOA.seedBytes("outgoing/photo.genc", rawMedia);

    const sharedSecret = ENCODER.encode("media-secret-32bytes-00000000003");
    let completedUri: string | null = null;

    const storeA = new MemoryMeshRelayStore();
    const storeB = new MemoryMeshRelayStore();
    const svcA = new MeshRelayService({
      transport: tA,
      store: storeA,
      fileIO: fileIOA,
      powDifficultyBits: 4,
    });
    const svcB = new MeshRelayService({
      transport: tB,
      store: storeB,
      fileIO: fileIOB,
      powDifficultyBits: 4,
      onIncomingMediaComplete: ({ destUri }) => {
        completedUri = destUri;
      },
    });
    svcB.registerRoute({ conversationId: "conv-ab", kind: "direct", sharedSecret });

    await Promise.all([svcA.initialize(), svcB.initialize()]);
    await Promise.all([
      svcA.updateSettings({ enabled: true, mode: "always_on" }),
      svcB.updateSettings({ enabled: true, mode: "always_on" }),
    ]);

    // Unpaired BLE link triggers the speed-up prompt
    const check = svcA.checkBleMediaSpeedup("node-b");
    expect(check.shouldPrompt).toBe(true);
    expect(check.peerId).toBe("node-b");

    // User accepts pairing -> upgrades to Classic Bluetooth RFCOMM
    const paired = await svcA.upgradePeerToClassicBt("node-b");
    expect(paired).toBe(true);
    expect(svcA.checkBleMediaSpeedup("node-b").shouldPrompt).toBe(false);

    const sendRes = await svcA.sendMedia({
      peerId: "node-b",
      sharedSecret,
      transferId: "media-tx-1",
      sourceUri: "outgoing/photo.genc",
      fileName: "photo.genc",
      mimeType: "application/octet-stream",
      chunkSize: 65_536,
    });
    await flushAsync(10);

    expect(sendRes.chunksSent).toBe(3);
    expect(sendRes.transportsUsed).toContain("classic_bt");
    expect(completedUri).not.toBeNull();
    const receivedBytes = await fileIOB.readChunk(completedUri!, 0, rawMedia.length);
    expect(receivedBytes).toEqual(rawMedia);

    const persistedB = await storeB.getMediaTransfer("media-tx-1");
    expect(persistedB?.state).toBe("completed");

    await Promise.all([svcA.dispose(), svcB.dispose()]);
  });

  it("rejects invalid PoW, expired packets, and per-peer spam floods", async () => {
    const net = new SimulatedMeshNetwork();
    const tA = net.registerNode("node-a");
    const storeA = new MemoryMeshRelayStore();
    const msgA = new MemoryMessageStore();
    const secret = ENCODER.encode("spam-test-secret-32bytes-0000004");

    const svcA = new MeshRelayService({
      transport: tA,
      store: storeA,
      messageStore: msgA,
      powDifficultyBits: 12,
      maxPacketsPerPeerPerWindow: 2,
      rateWindowMs: 60_000,
    });
    svcA.registerRoute({ conversationId: "conv-1", kind: "direct", sharedSecret: secret });
    await svcA.initialize();
    await svcA.updateSettings({ enabled: true, mode: "always_on" });

    // 1. Invalid PoW (0-bit nonce vs 12-bit requirement, tampered nonce)
    const badEnv = createMeshEnvelope({
      flags: MeshEnvelopeFlags.DIRECT_TEXT,
      sharedSecret: secret,
      innerPayload: ENCODER.encode("{}"),
      difficultyBits: 0,
    });
    badEnv.powNonce = new Uint8Array(8).fill(0xff);
    await svcA.handleIncomingPacket({
      peerId: "evil-peer",
      transport: "ble",
      data: encodeMeshEnvelope(badEnv),
      receivedAt: Date.now(),
    });
    expect(msgA.rows.size).toBe(0);

    // 2. Expired packet
    const expEnv = createMeshEnvelope({
      flags: MeshEnvelopeFlags.DIRECT_TEXT,
      sharedSecret: secret,
      innerPayload: ENCODER.encode("{}"),
      createdAt: Math.floor(Date.now() / 1000) - 90_000,
      ttlSeconds: 60,
      difficultyBits: 12,
    });
    await svcA.handleIncomingPacket({
      peerId: "evil-peer",
      transport: "ble",
      data: encodeMeshEnvelope(expEnv),
      receivedAt: Date.now(),
    });
    expect(msgA.rows.size).toBe(0);

    // 3. Rate-limit exceeded (3rd packet from same peer within window is dropped)
    const validEnv = createMeshEnvelope({
      flags: MeshEnvelopeFlags.DIRECT_TEXT,
      sharedSecret: secret,
      innerPayload: ENCODER.encode(
        JSON.stringify({
          kind: "direct_text",
          conversationId: "conv-1",
          clientMessageId: "flood-msg",
          senderUserId: "u1",
          senderDeviceId: "d1",
          bodyBase64: btoa("should be rate-limited"),
          createdAt: Date.now(),
        }),
      ),
      difficultyBits: 12,
    });
    await svcA.handleIncomingPacket({
      peerId: "evil-peer",
      transport: "ble",
      data: encodeMeshEnvelope(validEnv),
      receivedAt: Date.now(),
    });
    expect(msgA.rows.size).toBe(0);

    await svcA.dispose();
  });

  it("P2-03: drops tombstoned DIRECT_TEXT and GROUP_TEXT over mesh while delivering non-tombstoned ones", async () => {
    const net = new SimulatedMeshNetwork();
    const tA = net.registerNode("node-a");
    const tB = net.registerNode("node-b");
    net.connect("node-a", "node-b", { transports: ["lan"] });

    const directSecret = ENCODER.encode("tombstone-direct-32bytes-0000005");
    const groupSecret = ENCODER.encode("tombstone-group--32bytes-0000006");
    const tombstonedIds = new Set<string>(["expired-dm-1", "expired-grp-1"]);
    const msgB = new MemoryMessageStore();
    const incomingCallbacks: LocalMessage[] = [];

    const svcA = new MeshRelayService({
      transport: tA,
      store: new MemoryMeshRelayStore(),
      powDifficultyBits: 4,
    });
    const svcB = new MeshRelayService({
      transport: tB,
      store: new MemoryMeshRelayStore(),
      messageStore: msgB,
      powDifficultyBits: 4,
      isTombstoned: async (clientMessageId) => tombstonedIds.has(clientMessageId),
      onIncomingMessage: (msg) => incomingCallbacks.push(msg),
    });
    svcB.registerRoute({ conversationId: "conv-ab", kind: "direct", sharedSecret: directSecret });
    svcB.registerRoute({ conversationId: "grp-ab", kind: "group", sharedSecret: groupSecret });

    await Promise.all([svcA.initialize(), svcB.initialize()]);
    await Promise.all([
      svcA.updateSettings({ enabled: true, mode: "always_on" }),
      svcB.updateSettings({ enabled: true, mode: "always_on" }),
    ]);

    // Tombstoned DIRECT_TEXT -> dropped silently
    await svcA.sendDirectText({
      conversationId: "conv-ab",
      clientMessageId: "expired-dm-1",
      senderUserId: "user-a",
      senderDeviceId: "dev-a",
      sharedSecret: directSecret,
      payloadBytes: ENCODER.encode("Expired DM should not resurrect"),
    });
    // Non-tombstoned DIRECT_TEXT -> delivered normally
    await svcA.sendDirectText({
      conversationId: "conv-ab",
      clientMessageId: "live-dm-1",
      senderUserId: "user-a",
      senderDeviceId: "dev-a",
      sharedSecret: directSecret,
      payloadBytes: ENCODER.encode("Fresh DM over mesh"),
    });
    // Tombstoned GROUP_TEXT -> dropped silently
    await svcA.sendGroupText({
      groupId: "grp-ab",
      clientMessageId: "expired-grp-1",
      senderUserId: "user-a",
      senderDeviceId: "dev-a",
      sharedSecret: groupSecret,
      payloadBytes: ENCODER.encode("Expired group msg should not resurrect"),
    });
    // Non-tombstoned GROUP_TEXT -> delivered normally
    await svcA.sendGroupText({
      groupId: "grp-ab",
      clientMessageId: "live-grp-1",
      senderUserId: "user-a",
      senderDeviceId: "dev-a",
      sharedSecret: groupSecret,
      payloadBytes: ENCODER.encode("Fresh group msg over mesh"),
    });
    await flushAsync();

    expect(await msgB.getByClientId("expired-dm-1")).toBeNull();
    expect(await msgB.getByClientId("expired-grp-1")).toBeNull();
    expect((await msgB.getByClientId("live-dm-1"))?.plaintext).toBe("Fresh DM over mesh");
    expect((await msgB.getByClientId("live-grp-1"))?.plaintext).toBe("Fresh group msg over mesh");
    expect(incomingCallbacks.map((m) => m.clientId)).toEqual(["live-dm-1", "live-grp-1"]);

    await Promise.all([svcA.dispose(), svcB.dispose()]);
  });

  it("P2-03: drops tombstoned MEDIA_MANIFEST and ignores its subsequent chunks", async () => {
    const net = new SimulatedMeshNetwork();
    const tA = net.registerNode("node-a");
    const tB = net.registerNode("node-b");
    net.connect("node-a", "node-b", { transports: ["lan"] });

    const fileIOA = new InMemoryMeshFileIO();
    const fileIOB = new InMemoryMeshFileIO();
    const rawMedia = new Uint8Array(70_000);
    for (let i = 0; i < rawMedia.length; i++) rawMedia[i] = (i * 17) & 0xff;
    await fileIOA.seedBytes("outgoing/expired.genc", rawMedia);

    const sharedSecret = ENCODER.encode("tombstone-media--32bytes-0000007");
    const completedTransfers: string[] = [];
    const storeB = new MemoryMeshRelayStore();

    const svcA = new MeshRelayService({
      transport: tA,
      store: new MemoryMeshRelayStore(),
      fileIO: fileIOA,
      powDifficultyBits: 4,
    });
    const svcB = new MeshRelayService({
      transport: tB,
      store: storeB,
      fileIO: fileIOB,
      powDifficultyBits: 4,
      isTombstoned: async (id) => id === "expired-media-tx-1",
      onIncomingMediaComplete: ({ transferId }) => {
        completedTransfers.push(transferId);
      },
    });
    svcB.registerRoute({ conversationId: "conv-media", kind: "direct", sharedSecret });

    await Promise.all([svcA.initialize(), svcB.initialize()]);
    await Promise.all([
      svcA.updateSettings({ enabled: true, mode: "always_on" }),
      svcB.updateSettings({ enabled: true, mode: "always_on" }),
    ]);

    await svcA.sendMedia({
      peerId: "node-b",
      sharedSecret,
      transferId: "expired-media-tx-1",
      sourceUri: "outgoing/expired.genc",
      fileName: "expired.genc",
      mimeType: "application/octet-stream",
      chunkSize: 65_536,
    });
    await flushAsync(8);

    expect(completedTransfers).toEqual([]);
    expect(await storeB.getMediaTransfer("expired-media-tx-1")).toBeNull();

    await Promise.all([svcA.dispose(), svcB.dispose()]);
  });
});
