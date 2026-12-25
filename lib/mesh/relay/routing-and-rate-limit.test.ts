import { describe, expect, it } from "vitest";
import { createMeshEnvelope } from "../mesh-envelope";
import { DEFAULT_MESH_SETTINGS, MeshEnvelopeFlags, type MeshPeer } from "../mesh-types";
import {
  applyClassicBtBondToPeer,
  choosePeerTransport,
  combineRoutes,
  evaluateBleMediaSpeedup,
  findMatchingRoute,
  PeerRateLimiter,
  selectRelayTargetPeers,
  shouldRadiosBeRunning,
} from "./routing-and-rate-limit";
import type { MeshRouteEntry } from "./types";

const SECRET_A = new TextEncoder().encode("secret-route-a-32bytes-padded!!!");
const SECRET_B = new TextEncoder().encode("secret-route-b-32bytes-padded!!!");

function makePeer(overrides: Partial<MeshPeer> = {}): MeshPeer {
  return {
    peerId: "peer-1",
    transports: ["ble"],
    pairedClassicBt: false,
    lastSeenAt: 1000,
    ...overrides,
  };
}

describe("mesh routing and rate-limit helpers", () => {
  it("enforces sliding-window per-peer rate limits and clears cleanly", () => {
    const limiter = new PeerRateLimiter(2, 1000);
    expect(limiter.allow("p1", 100)).toBe(true);
    expect(limiter.allow("p1", 200)).toBe(true);
    expect(limiter.allow("p1", 300)).toBe(false);
    expect(limiter.allow("p2", 300)).toBe(true);
    expect(limiter.allow("p1", 1101)).toBe(true);
    limiter.clearPeer("p1");
    expect(limiter.allow("p1", 1102)).toBe(true);
    limiter.clearAll();
    expect(limiter.allow("p1", 1102)).toBe(true);
  });

  it("merges static/dynamic routes and matches rotating routing tags", () => {
    const s = new Map<string, MeshRouteEntry>([
      ["c1", { conversationId: "c1", kind: "direct", sharedSecret: SECRET_A }],
    ]);
    const merged = combineRoutes(s, [
      { conversationId: "c1", kind: "direct", sharedSecret: SECRET_B },
      { conversationId: "c2", kind: "group", sharedSecret: SECRET_A },
    ]);
    expect(merged).toHaveLength(2);
    expect(merged.find((r) => r.conversationId === "c1")?.sharedSecret).toBe(SECRET_B);

    const env = createMeshEnvelope({
      flags: MeshEnvelopeFlags.DIRECT_TEXT,
      sharedSecret: SECRET_A,
      innerPayload: new TextEncoder().encode("hi"),
      createdAt: 3600 * 10,
      difficultyBits: 1,
    });
    expect(findMatchingRoute(env.routingTag, merged, 3600 * 10, 1)?.conversationId).toBe("c2");
    expect(findMatchingRoute(env.routingTag, [merged[0]!], 3600 * 10, 1)).toBeNull();
  });

  it("applies radio activation, BLE speedup prompt, bonding, transport choice, and relay targets", () => {
    expect(
      shouldRadiosBeRunning({
        settings: { enabled: false, mode: "always_on" },
        serverReachable: false,
        manualOverrideActive: true,
      }),
    ).toBe(false);
    expect(
      shouldRadiosBeRunning({
        settings: { enabled: true, mode: "always_on" },
        serverReachable: true,
        manualOverrideActive: false,
      }),
    ).toBe(true);
    expect(
      shouldRadiosBeRunning({
        settings: { enabled: true, mode: "auto_fallback" },
        serverReachable: true,
        manualOverrideActive: false,
      }),
    ).toBe(false);
    expect(
      shouldRadiosBeRunning({
        settings: { enabled: true, mode: "auto_fallback" },
        serverReachable: true,
        manualOverrideActive: true,
      }),
    ).toBe(true);

    const peerBle = makePeer({ peerId: "ble-peer", transports: ["ble"], pairedClassicBt: false });
    const peers = new Map([[peerBle.peerId, peerBle]]);
    const settings = { ...DEFAULT_MESH_SETTINGS, enabled: true };
    const speedup = evaluateBleMediaSpeedup({
      active: true,
      settings,
      capabilities: {
        platform: "android",
        supportedTransports: ["ble", "classic_bt"],
        unsupportedTransports: {},
        ble: true,
        classicBt: true,
        supportsClassicPairing: true,
        wifiDirect: false,
        lan: false,
      },
      peers,
    });
    expect(speedup.shouldPrompt).toBe(true);
    expect(speedup.peerId).toBe("ble-peer");

    const bonded = applyClassicBtBondToPeer(peerBle);
    expect(bonded.pairedClassicBt).toBe(true);
    expect(bonded.transports).toContain("classic_bt");
    expect(choosePeerTransport(bonded, settings, "ble")).toBe("ble");
    expect(choosePeerTransport(bonded, settings)).toBe("classic_bt");
    expect(choosePeerTransport(undefined, settings)).toBeNull();

    const targets = selectRelayTargetPeers(
      [makePeer({ peerId: "a" }), makePeer({ peerId: "b" }), makePeer({ peerId: "c" })],
      "b",
    );
    expect(targets.map((p) => p.peerId)).toEqual(["a", "c"]);
  });
});
