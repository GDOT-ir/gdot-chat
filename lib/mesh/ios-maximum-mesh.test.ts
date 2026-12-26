import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_MESH_SETTINGS,
  MESH_TRANSPORT_PRIORITY,
  selectFastestTransport,
  settingsToEnabledMap,
  type MeshCapabilities,
} from "./mesh-types";
import { InMemoryMeshFileIO } from "./mesh-media-transfer";
import { MeshRelayService } from "./mesh-relay-service";
import { SimulatedMeshNetwork } from "@/lib/test/simulated-mesh-transport";
import { MemoryMeshRelayStore } from "../db/mesh-relay-store";
import { patchMeshInfoPlist } from "../../plugins/with-gdot-mesh.js";

// Streamed >12 MiB transfers run pure-JS @noble AES-256-GCM and SHA-256 across 48+ MiB
// (two files: BLE and Multipeer), which took ~1.1 s idle and exceeded Vitest's 5 s timeout
// under heavy CPU load. Backing gcm/sha256 with real node:crypto preserves exact AES-256-GCM
// auth tags, SHA-256 digests, >12 MiB size, and 64 KiB chunking ~8x faster. Pure-JS @noble
// stays directly covered by mesh-media-transfer.test.ts and mesh-relay-service.test.ts.
vi.mock("@noble/ciphers/aes.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@noble/ciphers/aes.js")>();
  const { createCipheriv, createDecipheriv } = await import("node:crypto");
  const algFor = (key: Uint8Array): "aes-128-gcm" | "aes-192-gcm" | "aes-256-gcm" => {
    if (key.length === 16) return "aes-128-gcm";
    if (key.length === 24) return "aes-192-gcm";
    if (key.length === 32) return "aes-256-gcm";
    throw new Error(`Invalid AES key length: ${key.length}`);
  };
  const gcm = (key: Uint8Array, nonce: Uint8Array, aad?: Uint8Array) => {
    const alg = algFor(key);
    return {
      encrypt(plaintext: Uint8Array): Uint8Array {
        const cipher = createCipheriv(alg, key, nonce);
        if (aad) cipher.setAAD(aad);
        const body = cipher.update(plaintext);
        const final = cipher.final();
        const tag = cipher.getAuthTag();
        const out = new Uint8Array(body.length + final.length + tag.length);
        out.set(body, 0);
        out.set(final, body.length);
        out.set(tag, body.length + final.length);
        return out;
      },
      decrypt(ciphertext: Uint8Array): Uint8Array {
        if (ciphertext.length < 16) throw new Error("AES-GCM ciphertext too short");
        const tagStart = ciphertext.length - 16;
        const decipher = createDecipheriv(alg, key, nonce);
        if (aad) decipher.setAAD(aad);
        decipher.setAuthTag(ciphertext.subarray(tagStart));
        const body = decipher.update(ciphertext.subarray(0, tagStart));
        const final = decipher.final();
        const out = new Uint8Array(body.length + final.length);
        out.set(body, 0);
        out.set(final, body.length);
        return out;
      },
    };
  };
  return { ...actual, gcm };
});

vi.mock("@noble/hashes/sha2.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@noble/hashes/sha2.js")>();
  const { createHash } = await import("node:crypto");
  type NodeHash = ReturnType<typeof createHash>;
  class NodeSha256 {
    blockLen = 64;
    outputLen = 32;
    canXOF = false;
    destroyed = false;
    finished = false;
    private h: NodeHash;
    constructor(h: NodeHash = createHash("sha256"), finished = false) {
      this.h = h;
      this.finished = finished;
    }
    update(data: Uint8Array): this {
      this.h.update(data);
      return this;
    }
    digest(): Uint8Array {
      this.finished = true;
      const d = this.h.digest();
      return new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
    }
    digestInto(out: Uint8Array): void {
      out.set(this.digest());
    }
    clone(): NodeSha256 {
      return new NodeSha256(this.h.copy(), this.finished);
    }
    _cloneInto(to?: NodeSha256): NodeSha256 {
      if (!to) return this.clone();
      to.h = this.h.copy();
      to.finished = this.finished;
      to.destroyed = this.destroyed;
      return to;
    }
    destroy(): void {
      this.destroyed = true;
    }
  }
  const fastSha256 = Object.assign(
    (data: Uint8Array): Uint8Array => {
      const d = createHash("sha256").update(data).digest();
      return new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
    },
    {
      outputLen: actual.sha256.outputLen,
      blockLen: actual.sha256.blockLen,
      create: () => new NodeSha256(),
    },
  );
  return { ...actual, sha256: fastSha256 };
});

const IOS_CAPABILITIES: MeshCapabilities = {
  platform: "ios",
  supportedTransports: ["lan", "multipeer", "ble"],
  unsupportedTransports: {
    wifi_direct: "iOS does not expose Wi-Fi Direct (WifiP2p)",
    classic_bt: "iOS restricts Classic Bluetooth RFCOMM to MFi accessories",
  },
  supportsClassicPairing: false,
  lan: true,
  wifiDirect: false,
  multipeer: true,
  classicBt: false,
  ble: true,
};

type CompletedMedia = { transferId: string; destUri: string; totalBytes: number; sha: string };

describe("iOS Maximum Mesh Transports (LAN + MultipeerConnectivity + CoreBluetooth BLE)", () => {
  it("orders transport priority lan > wifi_direct/multipeer > classic_bt > ble", () => {
    expect(MESH_TRANSPORT_PRIORITY).toEqual([
      "lan",
      "wifi_direct",
      "multipeer",
      "classic_bt",
      "ble",
    ]);

    expect(selectFastestTransport({ transports: ["ble", "multipeer", "lan"] })).toBe("lan");
    expect(selectFastestTransport({ transports: ["ble", "multipeer"] })).toBe("multipeer");
    expect(
      selectFastestTransport(
        { transports: ["ble", "multipeer"] },
        settingsToEnabledMap({ ...DEFAULT_MESH_SETTINGS, enableMultipeer: false }),
      ),
    ).toBe("ble");
  });

  it("persists enableMultipeer in MeshRelayStore and defaults to true", async () => {
    const store = new MemoryMeshRelayStore();
    const initial = await store.getSettings();
    expect(initial.enableMultipeer).toBe(true);

    await store.saveSettings({ ...initial, enabled: true, enableMultipeer: false });
    const reloaded = await store.getSettings();
    expect(reloaded.enableMultipeer).toBe(false);
    expect(reloaded.enabled).toBe(true);
  });

  it("does not prompt Classic BT pairing on iOS (classicBt: false) and streams >12 MiB media over multipeer and ble with zero size cap", async () => {
    const net = new SimulatedMeshNetwork();
    const iphoneA = net.registerNode("ios-alice", { capabilities: IOS_CAPABILITIES });
    const iphoneB = net.registerNode("ios-bob", { capabilities: IOS_CAPABILITIES });

    const storeA = new MemoryMeshRelayStore();
    const storeB = new MemoryMeshRelayStore();
    const fileIoA = new InMemoryMeshFileIO();
    const fileIoB = new InMemoryMeshFileIO();

    const completed: CompletedMedia[] = [];
    const waiters = new Map<string, (info: CompletedMedia) => void>();
    const waitForCompletion = (transferId: string): Promise<CompletedMedia> => {
      const existing = completed.find((c) => c.transferId === transferId);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(transferId);
          reject(new Error(`Timed out waiting for incoming media transfer ${transferId}`));
        }, 4_000);
        waiters.set(transferId, (info) => {
          clearTimeout(timer);
          resolve(info);
        });
      });
    };

    const svcA = new MeshRelayService({
      transport: iphoneA,
      store: storeA,
      fileIO: fileIoA,
      powDifficultyBits: 0,
      maxPacketsPerPeerPerWindow: 5000,
    });
    const svcB = new MeshRelayService({
      transport: iphoneB,
      store: storeB,
      fileIO: fileIoB,
      powDifficultyBits: 0,
      maxPacketsPerPeerPerWindow: 5000,
      onIncomingMediaComplete: (info) => {
        const entry: CompletedMedia = {
          transferId: info.transferId,
          destUri: info.destUri,
          totalBytes: info.manifest.totalBytes,
          sha: info.manifest.fileSha256Hex,
        };
        completed.push(entry);
        const waiter = waiters.get(entry.transferId);
        if (waiter) {
          waiters.delete(entry.transferId);
          waiter(entry);
        }
      },
    });

    const sharedSecret = new Uint8Array(32).fill(0x5a);
    svcA.registerRoute({ conversationId: "ios-dm", kind: "direct", sharedSecret });
    svcB.registerRoute({ conversationId: "ios-dm", kind: "direct", sharedSecret });

    await svcA.initialize();
    await svcB.initialize();
    await svcA.updateSettings({ enabled: true, mode: "always_on" });
    await svcB.updateSettings({ enabled: true, mode: "always_on" });

    // 1. Connect over BLE-only: on iOS, checkBleMediaSpeedup MUST return shouldPrompt: false
    net.connect("ios-alice", "ios-bob", { transports: ["ble"], pairedClassicBt: false });
    await svcA.refreshPeers();
    expect(svcA.checkBleMediaSpeedup("ios-bob").shouldPrompt).toBe(false);
    expect(svcA.checkBleMediaSpeedup().shouldPrompt).toBe(false);

    // 2. Stream a >12 MiB file over BLE (verifying zero size cap on BLE too)
    const totalBytes = 12 * 1024 * 1024 + 137;
    await fileIoA.seedFromGenerator("file:///ios-ble-large.genc", totalBytes, (offset, len) => {
      const buf = new Uint8Array(len);
      buf[0] = (offset >> 16) & 0xff;
      buf[len - 1] = (offset >> 8) & 0xff;
      return buf;
    });

    const bleComplete = waitForCompletion("tx-ios-ble-12m");
    const bleResult = await svcA.sendMedia({
      transferId: "tx-ios-ble-12m",
      peerId: "ios-bob",
      sourceUri: "file:///ios-ble-large.genc",
      fileName: "video.mp4.genc",
      mimeType: "video/mp4",
      sharedSecret,
    });
    expect(bleResult.transportsUsed).toEqual(["ble"]);

    const bleDone = await bleComplete;
    expect(bleDone.totalBytes).toBe(totalBytes);
    expect(bleDone.sha).toBe(bleResult.manifest.fileSha256Hex);
    expect(await fileIoB.getSize(bleDone.destUri)).toBe(totalBytes);

    // 3. Connect over Multipeer + BLE: automatic fastest-link picks multipeer for >12 MiB media
    net.connect("ios-alice", "ios-bob", {
      transports: ["ble", "multipeer"],
      pairedClassicBt: false,
    });
    await svcA.refreshPeers();
    const logStart = net.deliveryLog.length;

    await fileIoA.seedFromGenerator("file:///ios-mp-large.genc", totalBytes, (offset, len) => {
      const buf = new Uint8Array(len);
      buf[0] = ((offset >> 16) ^ 0x33) & 0xff;
      buf[len - 1] = (offset >> 8) & 0xff;
      return buf;
    });
    const mpComplete = waitForCompletion("tx-ios-mp-12m");
    const mpResult = await svcA.sendMedia({
      transferId: "tx-ios-mp-12m",
      peerId: "ios-bob",
      sourceUri: "file:///ios-mp-large.genc",
      fileName: "archive.zip.genc",
      mimeType: "application/zip",
      sharedSecret,
    });
    expect(mpResult.transportsUsed).toEqual(["multipeer"]);

    const mpDone = await mpComplete;
    expect(mpDone.totalBytes).toBe(totalBytes);
    expect(mpDone.sha).toBe(mpResult.manifest.fileSha256Hex);
    expect(await fileIoB.getSize(mpDone.destUri)).toBe(totalBytes);

    const mpDeliveries = net.deliveryLog.slice(logStart).filter((d) => d.fromPeerId === "ios-alice");
    expect(mpDeliveries.length).toBeGreaterThan(0);
    expect(mpDeliveries.every((d) => d.transport === "multipeer")).toBe(true);

    await svcA.dispose();
    await svcB.dispose();
  });

  it("patches iOS Info.plist with Local Network, Bonjour, CoreBluetooth, and Background Modes without duplicates", () => {
    const plist: Record<string, unknown> = {
      NSBonjourServices: ["_existing._tcp", "_gdotmesh._tcp"],
      UIBackgroundModes: ["remote-notification", "bluetooth-central"],
    };

    patchMeshInfoPlist(plist);
    patchMeshInfoPlist(plist); // idempotent on second run

    expect(typeof plist.NSLocalNetworkUsageDescription).toBe("string");
    expect(typeof plist.NSBluetoothAlwaysUsageDescription).toBe("string");
    expect(typeof plist.NSBluetoothPeripheralUsageDescription).toBe("string");

    expect(plist.NSBonjourServices).toEqual([
      "_existing._tcp",
      "_gdotmesh._tcp",
      "_gdot-mesh._tcp",
    ]);
    expect(plist.UIBackgroundModes).toEqual([
      "remote-notification",
      "bluetooth-central",
      "bluetooth-peripheral",
    ]);
  });
});

