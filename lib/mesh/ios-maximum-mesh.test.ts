import { describe, expect, it } from "vitest";

import {
  DEFAULT_MESH_SETTINGS,
  MESH_TRANSPORT_PRIORITY,
  selectFastestTransport,
  settingsToEnabledMap,
  type MeshCapabilities,
} from "./mesh-types";
import { InMemoryMeshFileIO } from "./mesh-media-transfer";
import { MeshRelayService } from "./mesh-relay-service";
import { SimulatedMeshNetwork } from "./simulated-mesh-transport";
import { MemoryMeshRelayStore } from "../db/mesh-relay-store";
import { patchMeshInfoPlist } from "../../plugins/with-gdot-mesh.js";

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

    const completed: { transferId: string; destUri: string; totalBytes: number; sha: string }[] =
      [];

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
        completed.push({
          transferId: info.transferId,
          destUri: info.destUri,
          totalBytes: info.manifest.totalBytes,
          sha: info.manifest.fileSha256Hex,
        });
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

    const bleResult = await svcA.sendMedia({
      transferId: "tx-ios-ble-12m",
      peerId: "ios-bob",
      sourceUri: "file:///ios-ble-large.genc",
      fileName: "video.mp4.genc",
      mimeType: "video/mp4",
      sharedSecret,
    });
    expect(bleResult.transportsUsed).toEqual(["ble"]);

    await new Promise((r) => setTimeout(r, 80));
    const bleDone = completed.find((c) => c.transferId === "tx-ios-ble-12m");
    expect(bleDone).toBeDefined();
    expect(bleDone!.totalBytes).toBe(totalBytes);
    expect(bleDone!.sha).toBe(bleResult.manifest.fileSha256Hex);
    expect(await fileIoB.getSize(bleDone!.destUri)).toBe(totalBytes);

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
    const mpResult = await svcA.sendMedia({
      transferId: "tx-ios-mp-12m",
      peerId: "ios-bob",
      sourceUri: "file:///ios-mp-large.genc",
      fileName: "archive.zip.genc",
      mimeType: "application/zip",
      sharedSecret,
    });
    expect(mpResult.transportsUsed).toEqual(["multipeer"]);

    await new Promise((r) => setTimeout(r, 80));
    const mpDone = completed.find((c) => c.transferId === "tx-ios-mp-12m");
    expect(mpDone).toBeDefined();
    expect(mpDone!.totalBytes).toBe(totalBytes);
    expect(mpDone!.sha).toBe(mpResult.manifest.fileSha256Hex);
    expect(await fileIoB.getSize(mpDone!.destUri)).toBe(totalBytes);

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
