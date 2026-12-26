import { signTestBytes } from "@/lib/test/sign-test-helper";
import { describe, expect, it, vi } from "vitest";
import { p256 } from "@noble/curves/p256";
import { bytesToBase64Url } from "@/lib/crypto/encoding";
import { fastSha256 } from "@/lib/crypto/fast-crypto";
import type { IContactTrustStore, ContactTrust } from "@/lib/identity/contact-trust-store";
import type { IDeviceListStore, StoredDeviceList } from "@/lib/identity/device-list-store";
import type { IOwnIdentityStore, OwnIdentity } from "@/lib/identity/own-identity-store";
import type { GdotMeshNativeModule } from "../../modules/gdot-mesh/src";
import { createBeaconKeyPair, MAX_CERT_LIFETIME_SECONDS } from "./mesh-beacon";
import {
  buildTrustedDeviceSnapshot,
  MESH_BEACON_CERT_KEY,
  MESH_BEACON_CERT_REFRESH_THRESHOLD_SECONDS,
  syncMeshBeaconIdentity,
  type MeshCertStorage,
} from "./mesh-beacon-cert";

function makeMik(seed: number): Uint8Array {
  return new Uint8Array(32).fill(seed);
}

function makeDeviceList(mikPublic: Uint8Array, devices: StoredDeviceList["signed"]["list"]["devices"], removed: StoredDeviceList["signed"]["list"]["removed"] = []): StoredDeviceList {
  return {
    listHash: new Uint8Array(32),
    verifiedAt: 1_700_000_000_000,
    signed: {
      body: new Uint8Array(0),
      signer: { kind: "MIK" },
      sigs: [signTestBytes("mesh-list", new Uint8Array([1]))],
      list: {
        accountId: "acc-1",
        version: 1,
        prevHash: new Uint8Array(32),
        issuedAt: 1_700_000_000_000,
        mikPublic,
        uskPublic: new Uint8Array(32),
        uskCertSig: signTestBytes("mesh-usk", new Uint8Array([2])),
        policy: { pendingWindowHours: 48, addMode: "pending", removeByDevices: "off" },
        devices,
        removed,
      },
    },
  };
}

function memStorage(): MeshCertStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: async (k) => data.get(k) ?? null,
    setItem: async (k, v) => { data.set(k, v); },
    deleteItem: async (k) => { data.delete(k); },
  };
}

describe("mesh-beacon-cert manager (SEC-59)", () => {
  it("builds offline snapshot excluding PENDING, removed, MIK-changed, and MIK-mismatched entries", async () => {
    const ownMik = makeMik(1);
    const aliceMik = makeMik(2);
    const changedMik = makeMik(3);
    const ownDsk = createBeaconKeyPair();
    const aliceActiveDsk = createBeaconKeyPair();
    const alicePendingDsk = createBeaconKeyPair();
    const aliceRemovedDsk = createBeaconKeyPair();
    const changedDsk = createBeaconKeyPair();

    const ownIdentityStore: IOwnIdentityStore = {
      get: async () => ({
        userId: "u-own",
        deviceId: "d-own",
        accountId: "acc-own",
        mikPublic: ownMik,
        uskPublic: new Uint8Array(32),
        uskPrivateWrapped: new Uint8Array(32),
        dskAlias: "gdot-dsk",
        dskPublic: ownDsk.publicKey,
        hwLevel: "TEE",
        createdAt: 1,
      } as OwnIdentity),
      save: async () => {},
      clear: async () => {},
      savePendingUsk: async () => {},
      getPendingUsk: async () => null,
      clearPendingUsk: async () => {},
    };

    const contactTrustStore: IContactTrustStore = {
      get: async () => null,
      save: async () => {},
      delete: async () => {},
      list: async (): Promise<ContactTrust[]> => [
        { userId: "u-alice", mikPublic: aliceMik, pinnedAt: 1, ackVersion: 1, crossSig: null, crossSignedAt: null, strict: false, mikChangedTo: null, legacyChecked: true },
        { userId: "u-changed", mikPublic: changedMik, pinnedAt: 1, ackVersion: 1, crossSig: null, crossSignedAt: null, strict: false, mikChangedTo: makeMik(9), legacyChecked: true },
      ],
    };

    const lists: Record<string, StoredDeviceList> = {
      "u-own": makeDeviceList(ownMik, [
        { deviceId: "d-own", identityKey: new Uint8Array(33), dskPublic: ownDsk.publicKey, dskCert: { kind: "MIK", sig: signTestBytes("mesh-dsk-cert", new Uint8Array([3])) }, hwLevel: "TEE", state: "ACTIVE", addedInVersion: 1, activatesAt: null, encName: new Uint8Array(0) },
      ]),
      "u-alice": makeDeviceList(
        aliceMik,
        [
          { deviceId: "d-alice-1", identityKey: new Uint8Array(33), dskPublic: aliceActiveDsk.publicKey, dskCert: { kind: "MIK", sig: signTestBytes("mesh-dsk-cert", new Uint8Array([3])) }, hwLevel: "TEE", state: "ACTIVE", addedInVersion: 1, activatesAt: null, encName: new Uint8Array(0) },
          { deviceId: "d-alice-pending", identityKey: new Uint8Array(33), dskPublic: alicePendingDsk.publicKey, dskCert: { kind: "MIK", sig: signTestBytes("mesh-dsk-cert", new Uint8Array([3])) }, hwLevel: "TEE", state: "PENDING", addedInVersion: 1, activatesAt: 9999999999999, encName: new Uint8Array(0) },
          { deviceId: "d-alice-removed", identityKey: new Uint8Array(33), dskPublic: aliceRemovedDsk.publicKey, dskCert: { kind: "MIK", sig: signTestBytes("mesh-dsk-cert", new Uint8Array([3])) }, hwLevel: "TEE", state: "ACTIVE", addedInVersion: 1, activatesAt: null, encName: new Uint8Array(0) },
        ],
        [{ deviceId: "d-alice-removed", reason: "REVOKE" }],
      ),
      "u-changed": makeDeviceList(changedMik, [
        { deviceId: "d-changed", identityKey: new Uint8Array(33), dskPublic: changedDsk.publicKey, dskCert: { kind: "MIK", sig: signTestBytes("mesh-dsk-cert", new Uint8Array([3])) }, hwLevel: "TEE", state: "ACTIVE", addedInVersion: 1, activatesAt: null, encName: new Uint8Array(0) },
      ]),
    };

    const deviceListStore: IDeviceListStore = {
      save: async () => {},
      latest: async (uid) => lists[uid] ?? null,
      chain: async () => [],
      clear: async () => {},
    };

    const snap = await buildTrustedDeviceSnapshot({ ownIdentityStore, contactTrustStore, deviceListStore });
    expect(snap.knownUserIds).toEqual(["u-own", "u-alice"]);
    expect(snap.devices.map((d) => `${d.userId}|${d.deviceId}`)).toEqual([
      "u-own|d-own",
      "u-alice|d-alice-1",
    ]);
  });

  it("issues, caches, reuses, and proactively rotates GDOTMBC2 cert before expiry", async () => {
    const ownMik = makeMik(1);
    const ownDsk = createBeaconKeyPair();
    const beacon = createBeaconKeyPair();
    const storage = memStorage();
    let now = 1_700_000_000;

    const signMock = vi.fn(async (_alias: string, data: Uint8Array) =>
      p256.sign(fastSha256(data), ownDsk.privateKey, { lowS: true, prehash: false }).toCompactRawBytes(),
    );
    const setBeaconCert = vi.fn(async (_cert: string | null) => true);
    const setTrustedDeviceKeys = vi.fn(async () => true);

    const native = {
      getStatus: async () => ({ running: false, activeTransports: [], peerCount: 0, beaconPublicKey: bytesToBase64Url(beacon.publicKey) }),
      setBeaconCert,
      setTrustedDeviceKeys,
    } as unknown as GdotMeshNativeModule;

    const ownIdentityStore: IOwnIdentityStore = {
      get: async () => ({
        userId: "u-own",
        deviceId: "d-own",
        accountId: "acc-own",
        mikPublic: ownMik,
        uskPublic: new Uint8Array(32),
        uskPrivateWrapped: new Uint8Array(32),
        dskAlias: "gdot-dsk",
        dskPublic: ownDsk.publicKey,
        hwLevel: "TEE",
        createdAt: 1,
      } as OwnIdentity),
      save: async () => {},
      clear: async () => {},
      savePendingUsk: async () => {},
      getPendingUsk: async () => null,
      clearPendingUsk: async () => {},
    };
    const contactTrustStore: IContactTrustStore = { get: async () => null, save: async () => {}, delete: async () => {}, list: async () => [] };
    const deviceListStore: IDeviceListStore = { save: async () => {}, latest: async () => null, chain: async () => [], clear: async () => {} };

    // 1. First sync issues fresh 24h cert and persists it
    const r1 = await syncMeshBeaconIdentity({ native, ownIdentityStore, contactTrustStore, deviceListStore, hardwareKeys: { sign: signMock }, storage, nowSec: () => now });
    expect(r1.synced).toBe(true);
    expect(r1.rotated).toBe(true);
    expect(signMock).toHaveBeenCalledTimes(1);
    expect(storage.data.has(MESH_BEACON_CERT_KEY)).toBe(true);

    // 2. Within window (>= 6h remaining) reuses cached cert without re-signing
    now += 3600;
    const r2 = await syncMeshBeaconIdentity({ native, ownIdentityStore, contactTrustStore, deviceListStore, hardwareKeys: { sign: signMock }, storage, nowSec: () => now });
    expect(r2.rotated).toBe(false);
    expect(signMock).toHaveBeenCalledTimes(1);

    // 3. When < 6h remain, rotates proactively
    now = 1_700_000_000 + MAX_CERT_LIFETIME_SECONDS - MESH_BEACON_CERT_REFRESH_THRESHOLD_SECONDS + 10;
    const r3 = await syncMeshBeaconIdentity({ native, ownIdentityStore, contactTrustStore, deviceListStore, hardwareKeys: { sign: signMock }, storage, nowSec: () => now });
    expect(r3.rotated).toBe(true);
    expect(signMock).toHaveBeenCalledTimes(2);
  });
});
