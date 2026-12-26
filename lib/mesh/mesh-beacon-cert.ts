/**
 * Manages issuance, SecureStore persistence, proactive rotation, and native sync of
 * GDOTMBC2 mesh beacon certificates (beacon P-256 key -> DSK -> MIK-signed device list).
 *
 * Storage rule (keychain-accessibility guard): cached cert is stored ONLY in
 * expo-secure-store with WHEN_UNLOCKED_THIS_DEVICE_ONLY (never plaintext AsyncStorage).
 */
import * as SecureStore from "expo-secure-store";
import { base64UrlToBytes, bytesToBase64Url } from "@/lib/crypto/encoding";
import type { IContactTrustStore } from "@/lib/identity/contact-trust-store";
import type { IDeviceListStore } from "@/lib/identity/device-list-store";
import type { HardwareKeys } from "@/lib/identity/hardware-keys";
import type { IOwnIdentityStore } from "@/lib/identity/own-identity-store";
import type { GdotMeshNativeModule, NativeTrustedDeviceEntry } from "../../modules/gdot-mesh/src";
import {
  buildSignedBeaconCert,
  MAX_CERT_LIFETIME_SECONDS,
  MAX_TRUSTED_DEVICES,
  parseAndVerifyBeaconCert,
  type VerifiedBeaconCert,
} from "./mesh-beacon";

export const MESH_BEACON_CERT_KEY = "gdot_mesh_beacon_cert_v2";
export const MESH_BEACON_CERT_REFRESH_THRESHOLD_SECONDS = 6 * 3600; // rotate when < 6h left

const SECURE_STORE_OPTS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

export interface MeshCertStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  deleteItem(key: string): Promise<void>;
}

export const defaultMeshCertStorage: MeshCertStorage = {
  getItem: (k) => SecureStore.getItemAsync(k, SECURE_STORE_OPTS),
  setItem: (k, v) => SecureStore.setItemAsync(k, v, SECURE_STORE_OPTS),
  deleteItem: (k) => SecureStore.deleteItemAsync(k, SECURE_STORE_OPTS),
};

export interface TrustedDeviceSnapshot {
  knownUserIds: string[];
  devices: NativeTrustedDeviceEntry[];
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Builds an offline trusted-device-key snapshot from SQLCipher stores:
 * - Own account (own_identity + device_lists[own.userId])
 * - Pinned contacts (contact_trust where mikChangedTo === null + device_lists[c.userId])
 *
 * Only ACTIVE, non-removed devices whose list.mikPublic matches the pinned MIK are included.
 * Accounts whose device list is present are added to knownUserIds even if all devices were
 * revoked, so native rejects revoked devices instead of treating them as unknown strangers.
 */
export async function buildTrustedDeviceSnapshot(deps: {
  ownIdentityStore: IOwnIdentityStore;
  contactTrustStore: IContactTrustStore;
  deviceListStore: IDeviceListStore;
}): Promise<TrustedDeviceSnapshot> {
  const knownUsers = new Set<string>();
  const devices: NativeTrustedDeviceEntry[] = [];

  const appendAccount = async (userId: string, pinnedMik: Uint8Array) => {
    if (devices.length >= MAX_TRUSTED_DEVICES) return;
    const stored = await deps.deviceListStore.latest(userId);
    if (!stored) return;
    const list = stored.signed.list;
    if (!bytesEqual(list.mikPublic, pinnedMik)) return;

    knownUsers.add(userId);
    const removedIds = new Set(list.removed.map((r) => r.deviceId));
    for (const dev of list.devices) {
      if (devices.length >= MAX_TRUSTED_DEVICES) break;
      if (dev.state !== "ACTIVE") continue;
      if (removedIds.has(dev.deviceId)) continue;
      if (dev.dskPublic.length !== 65 || dev.dskPublic[0] !== 0x04) continue;
      devices.push({
        userId,
        deviceId: dev.deviceId,
        dskPublicBase64Url: bytesToBase64Url(dev.dskPublic),
      });
    }
  };

  const own = await deps.ownIdentityStore.get();
  if (own) {
    await appendAccount(own.userId, own.mikPublic);
    // Guarantee own current device is included when its stored list exists and matches MIK.
    if (knownUsers.has(own.userId)) {
      const hasOwnDev = devices.some((d) => d.userId === own.userId && d.deviceId === own.deviceId);
      if (!hasOwnDev && own.dskPublic.length === 65 && own.dskPublic[0] === 0x04) {
        const stored = await deps.deviceListStore.latest(own.userId);
        const removed = new Set(stored?.signed.list.removed.map((r) => r.deviceId) ?? []);
        const entry = stored?.signed.list.devices.find((d) => d.deviceId === own.deviceId);
        if (entry && entry.state === "ACTIVE" && !removed.has(own.deviceId)) {
          devices.push({
            userId: own.userId,
            deviceId: own.deviceId,
            dskPublicBase64Url: bytesToBase64Url(own.dskPublic),
          });
        }
      }
    }
  }

  const contacts = await deps.contactTrustStore.list();
  for (const contact of contacts) {
    if (devices.length >= MAX_TRUSTED_DEVICES) break;
    // Block contacts whose MIK changed until the user verifies and re-pins.
    if (contact.mikChangedTo !== null) continue;
    await appendAccount(contact.userId, contact.mikPublic);
  }

  return {
    knownUserIds: Array.from(knownUsers),
    devices,
  };
}

/**
 * Ensures the native mesh module holds:
 * 1. The latest offline MIK-verified trusted device key snapshot.
 * 2. A valid, unexpired GDOTMBC2 certificate signed by this device's hardware DSK.
 *    Reuses the cached SecureStore cert when it still matches the current beacon key,
 *    userId, deviceId, and DSK with >= 6h remaining; otherwise rotates and persists it.
 */
export async function syncMeshBeaconIdentity(deps: {
  native: GdotMeshNativeModule | null;
  ownIdentityStore: IOwnIdentityStore;
  contactTrustStore: IContactTrustStore;
  deviceListStore: IDeviceListStore;
  hardwareKeys: Pick<HardwareKeys, "sign">;
  storage?: MeshCertStorage;
  nowSec?: () => number;
}): Promise<{ synced: boolean; rotated: boolean; cert: VerifiedBeaconCert | null }> {
  const {
    native,
    ownIdentityStore,
    contactTrustStore,
    deviceListStore,
    hardwareKeys,
    storage = defaultMeshCertStorage,
    nowSec = () => Math.floor(Date.now() / 1000),
  } = deps;

  if (!native) {
    return { synced: false, rotated: false, cert: null };
  }

  const snapshot = await buildTrustedDeviceSnapshot({
    ownIdentityStore,
    contactTrustStore,
    deviceListStore,
  });
  await native.setTrustedDeviceKeys(snapshot.knownUserIds, snapshot.devices);

  const own = await ownIdentityStore.get();
  const status = await native.getStatus();
  const beaconPubB64 = status.beaconPublicKey;
  if (!own || !beaconPubB64) {
    await native.setBeaconCert(null);
    return { synced: true, rotated: false, cert: null };
  }

  const beaconPublicKey = base64UrlToBytes(beaconPubB64);
  const now = nowSec();

  // Reuse cached cert if valid for >= refresh threshold and bound to the exact same identity + keys.
  const cachedRaw = await storage.getItem(MESH_BEACON_CERT_KEY);
  if (cachedRaw) {
    const cached = parseAndVerifyBeaconCert(cachedRaw, {
      nowSec: now,
      expectedBeaconPublicKey: beaconPublicKey,
    });
    if (
      cached &&
      cached.userId === own.userId &&
      cached.deviceId === own.deviceId &&
      bytesEqual(cached.dskPublicKey, own.dskPublic) &&
      cached.expiresAtSec - now >= MESH_BEACON_CERT_REFRESH_THRESHOLD_SECONDS
    ) {
      const ok = await native.setBeaconCert(cached.raw);
      if (ok) {
        return { synced: true, rotated: false, cert: cached };
      }
    }
  }

  // Issue a fresh 24h cert signed by this device's hardware DSK (silent while app is unlocked).
  const raw = await buildSignedBeaconCert({
    beaconPublicKey,
    dskPublicKey: own.dskPublic,
    signWithDsk: (body) => hardwareKeys.sign(own.dskAlias, body),
    userId: own.userId,
    deviceId: own.deviceId,
    issuedAtSec: now,
    expiresAtSec: now + MAX_CERT_LIFETIME_SECONDS,
  });

  const verified = parseAndVerifyBeaconCert(raw, {
    nowSec: now,
    expectedBeaconPublicKey: beaconPublicKey,
  });
  if (!verified) {
    throw new Error("Newly issued GDOTMBC2 beacon cert failed self-verification");
  }

  await storage.setItem(MESH_BEACON_CERT_KEY, raw);
  const ok = await native.setBeaconCert(raw);
  return { synced: ok, rotated: true, cert: verified };
}
