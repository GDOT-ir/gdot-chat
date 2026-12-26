import type { SignalCryptoProvider, SignalCryptoStores } from "@/lib/crypto/signal-crypto-provider";
import type { SqlSignalCryptoStores } from "@/lib/crypto/sql-signal-crypto-stores";
import type { SealedSenderApi } from "@/lib/api/sealed-sender-api";

export type SealedDeliveryPolicy = "contacts" | "anyone";

/** SEC-89: thrown when a group sealed send fails with 401 because the group key was cleared/rotated. */
export class GroupDeliveryKeyRejectedError extends Error {
  readonly code = "GROUP_DELIVERY_KEY_REJECTED";
  constructor(readonly groupId: string, readonly clearedAt: number) {
    super("Group delivery key rejected; waiting for rotated key before sending sealed.");
    this.name = "GroupDeliveryKeyRejectedError";
  }
}

export type GroupSealedPendingReason = "key_rejected" | "empty_targets" | "unsealed_target" | "network_error";

/**
 * SEC-94: thrown when a group sealed send cannot complete while sealed sender is configured.
 * Callers queue in waiting_for_group_key with backoff instead of downgrading to groupsApi.send.
 */
export class GroupSealedSendPendingError extends Error {
  readonly code = "GROUP_SEALED_SEND_PENDING";
  constructor(
    readonly groupId: string,
    readonly reason: GroupSealedPendingReason,
    readonly clearedAt: number | null,
    message?: string,
  ) {
    super(message ?? `Group sealed send pending (${reason}); waiting for secure delivery.`);
    this.name = "GroupSealedSendPendingError";
  }
}

export type PeerSealedDeliveryReason =
  | "key_rejected"
  | "missing_key_closed"
  | "unsupported"
  | "capability_unavailable"
  | "network_error";

/**
 * SEC-91: thrown when a 1:1 or own-device sealed send cannot proceed while sealed sender is configured.
 * Callers MUST queue durably and wait for a valid key/capability instead of downgrading to identified send.
 */
export class PeerSealedDeliveryPendingError extends Error {
  readonly code = "PEER_SEALED_DELIVERY_PENDING";
  readonly permanent: boolean;
  constructor(
    readonly reason: PeerSealedDeliveryReason,
    readonly recipientUserId: string,
    readonly recipientDeviceId: string,
    message?: string,
  ) {
    super(message ?? `Sealed delivery pending (${reason}); waiting for secure delivery.`);
    this.name = "PeerSealedDeliveryPendingError";
    this.permanent = reason === "missing_key_closed" || reason === "unsupported";
  }
}

export const CERT_REFRESH_MARGIN_MS = 6 * 3600 * 1000;
export const CAPABILITY_CACHE_TTL_MS = 5 * 60 * 1000;

export interface SealedSenderStateStore {
  getOwnDeliveryKey(): Promise<string | null>;
  setOwnDeliveryKey(keyBase64: string): Promise<void>;
  getPolicy(): Promise<SealedDeliveryPolicy>;
  setPolicy(policy: SealedDeliveryPolicy): Promise<void>;
  getPeerDeliveryKey(deviceId: string): Promise<string | null>;
  setPeerDeliveryKey(deviceId: string, keyBase64: string, updatedAt?: number): Promise<void>;
  getPeerDeliveryKeyUpdatedAt?(deviceId: string): Promise<number>;
  deletePeerDeliveryKey(deviceId: string): Promise<void>;
  getGroupDeliveryKey(groupId: string): Promise<string | null>;
  setGroupDeliveryKey(groupId: string, keyBase64: string, updatedAt?: number): Promise<void>;
  deleteGroupDeliveryKey?(groupId: string, clearedAt?: number): Promise<void>;
  getGroupDeliveryKeyUpdatedAt?(groupId: string): Promise<number>;
  getGroupDeliveryKeyClearedAt?(groupId: string): Promise<number | null>;
}

export class InMemorySealedSenderStore implements SealedSenderStateStore {
  private ownKey: string | null = null;
  private policy: SealedDeliveryPolicy = "contacts";
  private peerKeys = new Map<string, string>();
  private peerKeyUpdatedAt = new Map<string, number>();
  private groupKeys = new Map<string, string>();
  private groupKeyUpdatedAt = new Map<string, number>();
  private groupKeyClearedAt = new Map<string, number>();

  async getOwnDeliveryKey() { return this.ownKey; }
  async setOwnDeliveryKey(k: string) { this.ownKey = k; }
  async getPolicy() { return this.policy; }
  async setPolicy(p: SealedDeliveryPolicy) { this.policy = p; }
  async getPeerDeliveryKey(id: string) { return this.peerKeys.get(id) ?? null; }
  async setPeerDeliveryKey(id: string, k: string, updatedAt?: number) {
    this.peerKeys.set(id, k);
    if (updatedAt !== undefined) this.peerKeyUpdatedAt.set(id, updatedAt);
  }
  async getPeerDeliveryKeyUpdatedAt(id: string) {
    return this.peerKeyUpdatedAt.get(id) ?? 0;
  }
  async deletePeerDeliveryKey(id: string) {
    this.peerKeys.delete(id);
    this.peerKeyUpdatedAt.delete(id);
  }
  async getGroupDeliveryKey(id: string) { return this.groupKeys.get(id) ?? null; }
  async setGroupDeliveryKey(id: string, k: string, updatedAt?: number) {
    this.groupKeys.set(id, k);
    this.groupKeyClearedAt.delete(id);
    if (updatedAt !== undefined) this.groupKeyUpdatedAt.set(id, updatedAt);
  }
  async deleteGroupDeliveryKey(id: string, clearedAt?: number) {
    this.groupKeys.delete(id);
    this.groupKeyClearedAt.set(id, clearedAt ?? Date.now());
  }
  async getGroupDeliveryKeyUpdatedAt(id: string) {
    return this.groupKeyUpdatedAt.get(id) ?? 0;
  }
  async getGroupDeliveryKeyClearedAt(id: string) {
    return this.groupKeyClearedAt.get(id) ?? null;
  }
}

export interface LocalSealedIdentity {
  userId: string;
  deviceId: string;
  identityPublicKey: Uint8Array;
  identityPrivateKey: Uint8Array;
}

export interface SealedServerConfig {
  serverId: string;
  senderCertPublicKey: string | null;
  libSignalTrustRootPublicKey?: string | null;
}

export interface SealedSenderServiceDeps {
  api: SealedSenderApi;
  store: SealedSenderStateStore;
  getServerConfig: () => SealedServerConfig | null;
  getLocalIdentity: () => Promise<LocalSealedIdentity | null>;
  lookupVerifiedDevice: (userId: string, deviceId: string) => Promise<{ active: boolean; identityKey: Uint8Array } | null>;
  /** SEC-26: returns true while this device is still PENDING (PUT /v1/devices/me/delivery-access is gated). */
  isDevicePending?: () => Promise<boolean>;
  clock?: () => number;
  /** Round 7 (Option 3): official native Rust libsignal provider & stores for Sealed Sender. */
  libSignal?: {
    provider: SignalCryptoProvider;
    stores: SqlSignalCryptoStores;
  };
}

export function to33ByteDjbKey(key: Uint8Array): Uint8Array {
  if (key.length === 33 && key[0] === 0x05) return key;
  if (key.length === 32) {
    const out = new Uint8Array(33);
    out[0] = 0x05;
    out.set(key, 1);
    return out;
  }
  return key;
}

export function overlayRemoteIdentity(
  stores: SignalCryptoStores,
  targetDeviceId: string,
  targetIdentityKey: Uint8Array,
): SignalCryptoStores {
  const key33 = to33ByteDjbKey(targetIdentityKey);
  return {
    ...stores,
    identity: {
      ...stores.identity,
      getRemoteIdentity: async (addr) => {
        if (addr.name === targetDeviceId && addr.deviceId === 1) return key33;
        return stores.identity.getRemoteIdentity(addr);
      },
      isTrustedIdentity: async (addr, key, dir) => {
        if (addr.name === targetDeviceId && addr.deviceId === 1) return true;
        return stores.identity.isTrustedIdentity(addr, key, dir);
      },
    },
  };
}
