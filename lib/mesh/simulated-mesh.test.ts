import { randomBytes } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";

import { NodeLibSignalProvider } from "../crypto/providers/node-libsignal-provider";
import {
  InMemorySignalCryptoStores,
  type SignalAddress,
  type SignalPreKeyBundle,
} from "../crypto/signal-crypto-provider";
import {
  canRelayMeshEnvelope,
  createMeshEnvelope,
  decodeMeshEnvelope,
  encodeMeshEnvelope,
  incrementEnvelopeHop,
  matchesRoutingTag,
  openMeshOuterPayload,
  verifyMeshPow,
} from "./mesh-envelope";
import {
  DEFAULT_MESH_SETTINGS,
  MeshEnvelopeFlags,
  selectFastestTransport,
  shouldPromptBleSpeedup,
  type MeshSettings,
} from "./mesh-types";
import { SimulatedMeshNetwork } from "@/lib/test/simulated-mesh-transport";

const ACTIVE_SETTINGS: MeshSettings = {
  ...DEFAULT_MESH_SETTINGS,
  enabled: true,
};

async function createSignalActor(provider: NodeLibSignalProvider, uuid: string, deviceId = 1) {
  const identity = await provider.generateIdentityKeyPair();
  const registrationId = await provider.generateRegistrationId();
  const stores = new InMemorySignalCryptoStores(identity, registrationId);

  const preKeyId = 101;
  const preKeyPair = await provider.generateEcKeyPair();
  await stores.preKey.savePreKey(preKeyId, await provider.createPreKeyRecord(preKeyId, preKeyPair));

  const signedPreKeyId = 202;
  const signedPreKeyPair = await provider.generateEcKeyPair();
  const signedPreKeySig = await provider.xeddsaSign(identity.privateKey, signedPreKeyPair.publicKey);
  await stores.signedPreKey.saveSignedPreKey(
    signedPreKeyId,
    await provider.createSignedPreKeyRecord(signedPreKeyId, Date.now(), signedPreKeyPair, signedPreKeySig),
  );

  const kyberPreKeyId = 303;
  const kyberGen = await provider.createKyberPreKeyRecord(
    kyberPreKeyId,
    Date.now(),
    identity.privateKey,
  );
  await stores.kyberPreKey.saveKyberPreKey(kyberPreKeyId, kyberGen.record);

  const address: SignalAddress = { name: uuid, deviceId };
  const bundle: SignalPreKeyBundle = {
    registrationId,
    deviceId,
    preKeyId,
    preKeyPublic: preKeyPair.publicKey,
    signedPreKeyId,
    signedPreKeyPublic: signedPreKeyPair.publicKey,
    signedPreKeySignature: signedPreKeySig,
    identityKey: identity.publicKey,
    kyberPreKeyId,
    kyberPreKeyPublic: kyberGen.publicKey,
    kyberPreKeySignature: kyberGen.signature,
  };
  return { uuid, deviceId, address, stores, bundle };
}

describe("SimulatedMeshNetwork & Multi-Transport Priority", () => {
  it("selects fastest transport in strict order: lan > wifi_direct > classic_bt > ble", async () => {
    expect(selectFastestTransport({ transports: ["ble", "classic_bt", "wifi_direct", "lan"] })).toBe("lan");
    expect(selectFastestTransport({ transports: ["ble", "classic_bt", "wifi_direct"] })).toBe("wifi_direct");
    expect(selectFastestTransport({ transports: ["ble", "classic_bt"] })).toBe("classic_bt");
    expect(selectFastestTransport({ transports: ["ble"] })).toBe("ble");
    expect(
      selectFastestTransport(
        { transports: ["lan", "ble"] },
        { lan: false, ble: true },
      ),
    ).toBe("ble");

    const net = new SimulatedMeshNetwork();
    const alice = net.registerNode("alice");
    const bob = net.registerNode("bob");
    await alice.start(ACTIVE_SETTINGS);
    await bob.start(ACTIVE_SETTINGS);
    net.connect("alice", "bob", { transports: ["ble", "wifi_direct", "lan"] });

    const used = await alice.sendBestEffort("bob", new Uint8Array([1, 2, 3]));
    expect(used).toBe("lan");
  });

  it("supports mobile hotspot host participating as a full LAN peer with connected clients", async () => {
    const net = new SimulatedMeshNetwork();
    const host = net.registerNode("hotspot-host");
    const client1 = net.registerNode("client-1");
    const client2 = net.registerNode("client-2");

    await host.start(ACTIVE_SETTINGS);
    await client1.start(ACTIVE_SETTINGS);
    await client2.start(ACTIVE_SETTINGS);

    net.connectHotspotGroup("hotspot-host", ["client-1", "client-2"]);

    const hostReceived: Uint8Array[] = [];
    const c2Received: Uint8Array[] = [];
    host.onPacketReceived((ev) => hostReceived.push(ev.data));
    client2.onPacketReceived((ev) => c2Received.push(ev.data));

    // Client-1 -> Hotspot host over LAN
    const t1 = await client1.sendBestEffort("hotspot-host", new TextEncoder().encode("hi-host"));
    expect(t1).toBe("lan");
    expect(hostReceived.length).toBe(1);
    expect(new TextDecoder().decode(hostReceived[0]!)).toBe("hi-host");

    // Hotspot host -> Client-2 over LAN
    const t2 = await host.sendBestEffort("client-2", new TextEncoder().encode("hi-from-host"));
    expect(t2).toBe("lan");
    expect(c2Received.length).toBe(1);
    expect(new TextDecoder().decode(c2Received[0]!)).toBe("hi-from-host");

    // Client-1 sees hotspot host marked as isHotspotHost
    const peersOfC1 = await client1.getPeers();
    expect(peersOfC1.find((p) => p.peerId === "hotspot-host")?.isHotspotHost).toBe(true);
    expect((await host.getStatus()).isHotspotHost).toBe(true);
  });

  it("relays a real libsignal PQXDH ciphertext across 3 nodes (A -> B -> C) where relay B cannot decrypt or identify sender/recipient", async () => {
    const provider = new NodeLibSignalProvider();
    const aliceSig = await createSignalActor(provider, "alice-uuid");
    const carolSig = await createSignalActor(provider, "carol-uuid");
    const relaySecret = randomBytes(32); // Relay B has its own unrelated secrets
    const aliceCarolMeshSecret = randomBytes(32);

    // Establish real libsignal PQXDH 1:1 session between Alice and Carol
    await provider.processPreKeyBundle(aliceSig.stores, carolSig.address, aliceSig.address, carolSig.bundle);
    const plaintext = "Meet at the library at 18:00 — encrypted with libsignal 0.109.3";
    const encrypted = await provider.signalEncrypt(
      aliceSig.stores,
      carolSig.address,
      aliceSig.address,
      new TextEncoder().encode(plaintext),
    );

    // Serialize libsignal ciphertext type + body as inner payload
    const innerPayload = new Uint8Array(1 + encrypted.body.length);
    innerPayload[0] = encrypted.type;
    innerPayload.set(encrypted.body, 1);

    const env = createMeshEnvelope({
      flags: MeshEnvelopeFlags.DIRECT_TEXT,
      sharedSecret: aliceCarolMeshSecret,
      innerPayload,
      difficultyBits: 8,
    });
    const wireFromA = encodeMeshEnvelope(env);

    // Network topology: A --(ble)-- B --(wifi_direct)-- C (A and C are NOT directly connected)
    const net = new SimulatedMeshNetwork();
    const nodeA = net.registerNode("node-A");
    const nodeB = net.registerNode("node-B");
    const nodeC = net.registerNode("node-C");

    await nodeA.start(ACTIVE_SETTINGS);
    await nodeB.start(ACTIVE_SETTINGS);
    await nodeC.start(ACTIVE_SETTINGS);

    net.connect("node-A", "node-B", { transports: ["ble"] });
    net.connect("node-B", "node-C", { transports: ["wifi_direct"] });

    let relayMatchedOwnTag = false;
    let relayCouldDecrypt = false;
    let relayForwarded = false;

    nodeB.onPacketReceived((ev) => {
      const rxEnv = decodeMeshEnvelope(ev.data);
      expect(verifyMeshPow(rxEnv, 8)).toBe(true);
      relayMatchedOwnTag = matchesRoutingTag(rxEnv.routingTag, relaySecret, rxEnv.createdAt);
      try {
        openMeshOuterPayload(
          relaySecret,
          rxEnv.envelopeId,
          rxEnv.routingTag,
          rxEnv.flags,
          rxEnv.payload,
        );
        relayCouldDecrypt = true;
      } catch {
        relayCouldDecrypt = false;
      }
      if (!relayMatchedOwnTag && canRelayMeshEnvelope(rxEnv, rxEnv.createdAt + 10)) {
        const nextHop = incrementEnvelopeHop(rxEnv);
        relayForwarded = true;
        void nodeB.sendBestEffort("node-C", encodeMeshEnvelope(nextHop));
      }
    });

    let carolDecryptedText: string | null = null;
    let carolObservedHopCount = -1;

    nodeC.onPacketReceived((ev) => {
      const rxEnv = decodeMeshEnvelope(ev.data);
      carolObservedHopCount = rxEnv.hopCount;
      expect(matchesRoutingTag(rxEnv.routingTag, aliceCarolMeshSecret, rxEnv.createdAt)).toBe(true);
      const opened = openMeshOuterPayload(
        aliceCarolMeshSecret,
        rxEnv.envelopeId,
        rxEnv.routingTag,
        rxEnv.flags,
        rxEnv.payload,
      );
      const cipherType = opened[0]!;
      const cipherBody = opened.subarray(1);
      void provider
        .signalDecrypt(carolSig.stores, aliceSig.address, carolSig.address, {
          type: cipherType,
          body: cipherBody,
        })
        .then((pt: Uint8Array) => {
          carolDecryptedText = new TextDecoder().decode(pt);
        });
    });

    await nodeA.sendBestEffort("node-B", wireFromA);
    // Allow async decrypt promise microtask to settle
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(relayMatchedOwnTag).toBe(false);
    expect(relayCouldDecrypt).toBe(false);
    expect(relayForwarded).toBe(true);
    expect(carolObservedHopCount).toBe(1);
    expect(carolDecryptedText).toBe(plaintext);
  });

  it("triggers BLE speed-up popup only for unpaired BLE media and upgrades to Classic BT on pair", async () => {
    const net = new SimulatedMeshNetwork();
    const alice = net.registerNode("alice");
    const bob = net.registerNode("bob");
    await alice.start(ACTIVE_SETTINGS);
    await bob.start(ACTIVE_SETTINGS);

    // Initially unpaired BLE-only link
    net.connect("alice", "bob", { transports: ["ble"], pairedClassicBt: false });

    const [bobBefore] = await alice.getPeers();
    expect(bobBefore).toBeDefined();
    // Text does NOT trigger speed-up popup
    expect(shouldPromptBleSpeedup(bobBefore!, false)).toBe(false);
    // Media DOES trigger speed-up popup
    expect(shouldPromptBleSpeedup(bobBefore!, true)).toBe(true);

    const pairEvents: string[] = [];
    alice.onPairStateChanged((ev) => pairEvents.push(ev.state));

    // User accepts popup -> requestClassicPair upgrades link to classic_bt
    const paired = await alice.requestClassicPair("bob");
    expect(paired).toBe(true);
    expect(pairEvents).toEqual(["bonding", "bonded"]);

    const [bobAfter] = await alice.getPeers();
    expect(bobAfter!.pairedClassicBt).toBe(true);
    expect(bobAfter!.transports).toContain("classic_bt");
    // Popup no longer needed once paired
    expect(shouldPromptBleSpeedup(bobAfter!, true)).toBe(false);
    // sendBestEffort now automatically chooses classic_bt over ble
    const chosen = await alice.sendBestEffort("bob", new Uint8Array([9, 8, 7]));
    expect(chosen).toBe("classic_bt");
  });
});
