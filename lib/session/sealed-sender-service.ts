/**
 * Round 6 Part 6a — Sealed Sender client manager.
 *
 * Manages:
 *   - Local 16-byte delivery access key & policy ("contacts" | "anyone")
 *   - Peer & group delivery access keys (learned inside E2EE messages)
 *   - 24h sender certificate fetching, verification & auto-refresh (< 6h remaining)
 *   - Recipient capability discovery & dual-accept fallback
 *   - Outbound sealed 1:1, own-device sync, group (including own device), and anonymous attachment uploads
 *   - Inbound unsealing + sender-certificate + verified-device-list checks + own-group-echo drop
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import {
  DELIVERY_ACCESS_KEY_BYTES,
  SealedSenderError,
  bytesEqual,
  generateDeliveryAccessKey,
  hashDeliveryAccessKey,
  normalizeIdentityKey32,
  sealEnvelope,
  unsealEnvelope,
  verifySenderCertificate,
} from "@/lib/crypto/sealed-sender";
import type { MessageEnvelopeDto } from "@/lib/api/api-types";
import type { DeviceSealedCapabilityDto, SealedGroupRecipientItem, SealedSenderApi } from "@/lib/api/sealed-sender-api";
import { ApiError } from "@/lib/api/api-client";

export type SealedDeliveryPolicy = "contacts" | "anyone";

const CERT_REFRESH_MARGIN_MS = 6 * 3600 * 1000;
const CAPABILITY_CACHE_TTL_MS = 5 * 60 * 1000;

export interface SealedSenderStateStore {
  getOwnDeliveryKey(): Promise<string | null>;
  setOwnDeliveryKey(keyBase64: string): Promise<void>;
  getPolicy(): Promise<SealedDeliveryPolicy>;
  setPolicy(policy: SealedDeliveryPolicy): Promise<void>;
  getPeerDeliveryKey(deviceId: string): Promise<string | null>;
  setPeerDeliveryKey(deviceId: string, keyBase64: string): Promise<void>;
  deletePeerDeliveryKey(deviceId: string): Promise<void>;
  getGroupDeliveryKey(groupId: string): Promise<string | null>;
  setGroupDeliveryKey(groupId: string, keyBase64: string): Promise<void>;
}

export class InMemorySealedSenderStore implements SealedSenderStateStore {
  private ownKey: string | null = null;
  private policy: SealedDeliveryPolicy = "contacts";
  private peerKeys = new Map<string, string>();
  private groupKeys = new Map<string, string>();

  async getOwnDeliveryKey() { return this.ownKey; }
  async setOwnDeliveryKey(k: string) { this.ownKey = k; }
  async getPolicy() { return this.policy; }
  async setPolicy(p: SealedDeliveryPolicy) { this.policy = p; }
  async getPeerDeliveryKey(id: string) { return this.peerKeys.get(id) ?? null; }
  async setPeerDeliveryKey(id: string, k: string) { this.peerKeys.set(id, k); }
  async deletePeerDeliveryKey(id: string) { this.peerKeys.delete(id); }
  async getGroupDeliveryKey(id: string) { return this.groupKeys.get(id) ?? null; }
  async setGroupDeliveryKey(id: string, k: string) { this.groupKeys.set(id, k); }
}

export class AsyncStorageSealedSenderStore implements SealedSenderStateStore {
  private readonly prefix: string;
  constructor(profileId: string) {
    this.prefix = "gdot_sealed_v1_" + profileId + "_";
  }
  async getOwnDeliveryKey() { return AsyncStorage.getItem(this.prefix + "own_key"); }
  async setOwnDeliveryKey(k: string) { await AsyncStorage.setItem(this.prefix + "own_key", k); }
  async getPolicy(): Promise<SealedDeliveryPolicy> {
    const raw = await AsyncStorage.getItem(this.prefix + "policy");
    return raw === "anyone" ? "anyone" : "contacts";
  }
  async setPolicy(p: SealedDeliveryPolicy) { await AsyncStorage.setItem(this.prefix + "policy", p); }
  async getPeerDeliveryKey(id: string) { return AsyncStorage.getItem(this.prefix + "peer_" + id); }
  async setPeerDeliveryKey(id: string, k: string) { await AsyncStorage.setItem(this.prefix + "peer_" + id, k); }
  async deletePeerDeliveryKey(id: string) { await AsyncStorage.removeItem(this.prefix + "peer_" + id); }
  async getGroupDeliveryKey(id: string) { return AsyncStorage.getItem(this.prefix + "grp_" + id); }
  async setGroupDeliveryKey(id: string, k: string) { await AsyncStorage.setItem(this.prefix + "grp_" + id, k); }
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
}

export interface SealedSenderServiceDeps {
  api: SealedSenderApi;
  store: SealedSenderStateStore;
  getServerConfig: () => SealedServerConfig | null;
  getLocalIdentity: () => Promise<LocalSealedIdentity | null>;
  lookupVerifiedDevice: (userId: string, deviceId: string) => Promise<{ active: boolean; identityKey: Uint8Array } | null>;
  clock?: () => number;
}

export class SealedSenderService {
  private readonly clock: () => number;
  private cachedCert: { bytes: Uint8Array; expiresAtMs: number; serverId: string } | null = null;
  private capCache = new Map<string, { at: number; caps: Map<string, DeviceSealedCapabilityDto> }>();

  constructor(private readonly deps: SealedSenderServiceDeps) {
    this.clock = deps.clock ?? (() => Date.now());
  }

  isConfigured(): boolean {
    const cfg = this.deps.getServerConfig();
    return Boolean(cfg && cfg.serverId && cfg.senderCertPublicKey);
  }

  async getPolicy(): Promise<SealedDeliveryPolicy> {
    return this.deps.store.getPolicy();
  }

  async getOwnDeliveryKeyBase64(): Promise<string> {
    let existing = await this.deps.store.getOwnDeliveryKey();
    if (!existing) {
      existing = bytesToBase64(generateDeliveryAccessKey());
      await this.deps.store.setOwnDeliveryKey(existing);
    }
    return existing;
  }

  async ensureRegistered(): Promise<void> {
    if (!this.isConfigured()) return;
    const keyB64 = await this.getOwnDeliveryKeyBase64();
    const hashB64 = bytesToBase64(hashDeliveryAccessKey(base64ToBytes(keyB64)));
    const policy = await this.deps.store.getPolicy();
    await this.deps.api.updateDeliveryAccess({
      deliveryAccessKeyHashBase64: hashB64,
      allowUnidentifiedFromAnyone: policy === "anyone",
      sealedSenderSupported: true,
    });
  }

  async setPolicy(policy: SealedDeliveryPolicy): Promise<void> {
    await this.deps.store.setPolicy(policy);
    if (!this.isConfigured()) return;
    const keyB64 = await this.getOwnDeliveryKeyBase64();
    const hashB64 = bytesToBase64(hashDeliveryAccessKey(base64ToBytes(keyB64)));
    await this.deps.api.updateDeliveryAccess({
      deliveryAccessKeyHashBase64: hashB64,
      allowUnidentifiedFromAnyone: policy === "anyone",
      sealedSenderSupported: true,
    });
  }

  async rotateDeliveryAccessKey(): Promise<string> {
    const fresh = bytesToBase64(generateDeliveryAccessKey());
    await this.deps.store.setOwnDeliveryKey(fresh);
    if (this.isConfigured()) {
      const hashB64 = bytesToBase64(hashDeliveryAccessKey(base64ToBytes(fresh)));
      const policy = await this.deps.store.getPolicy();
      await this.deps.api.updateDeliveryAccess({
        deliveryAccessKeyHashBase64: hashB64,
        allowUnidentifiedFromAnyone: policy === "anyone",
        sealedSenderSupported: true,
      });
    }
    return fresh;
  }

  async rememberPeerDeliveryKey(deviceId: string, keyBase64: string): Promise<void> {
    try {
      const raw = base64ToBytes(keyBase64);
      if (raw.length !== DELIVERY_ACCESS_KEY_BYTES) return;
      await this.deps.store.setPeerDeliveryKey(deviceId, keyBase64);
    } catch {
      // Ignore malformed peer key.
    }
  }

  async rememberGroupDeliveryKey(groupId: string, keyBase64: string): Promise<void> {
    try {
      const raw = base64ToBytes(keyBase64);
      if (raw.length !== DELIVERY_ACCESS_KEY_BYTES) return;
      await this.deps.store.setGroupDeliveryKey(groupId, keyBase64);
    } catch {
      // Ignore malformed group key.
    }
  }

  async ensureGroupDeliveryKey(groupId: string): Promise<string | null> {
    let existing = await this.deps.store.getGroupDeliveryKey(groupId);
    if (existing) return existing;
    if (!this.isConfigured()) return null;
    const fresh = bytesToBase64(generateDeliveryAccessKey());
    const hashB64 = bytesToBase64(hashDeliveryAccessKey(base64ToBytes(fresh)));
    await this.deps.api.updateGroupDeliveryAccess(groupId, hashB64);
    await this.deps.store.setGroupDeliveryKey(groupId, fresh);
    return fresh;
  }

  clearCapabilityCache(userId?: string): void {
    if (userId) this.capCache.delete(userId);
    else this.capCache.clear();
  }

  async getValidSenderCertificate(): Promise<Uint8Array | null> {
    const cfg = this.deps.getServerConfig();
    if (!cfg || !cfg.serverId || !cfg.senderCertPublicKey) return null;
    const now = this.clock();
    if (
      this.cachedCert &&
      this.cachedCert.serverId === cfg.serverId &&
      this.cachedCert.expiresAtMs - now > CERT_REFRESH_MARGIN_MS
    ) {
      return this.cachedCert.bytes;
    }
    const dto = await this.deps.api.getSenderCertificate();
    const certBytes = base64ToBytes(dto.certificateBase64);
    const pinnedPub = base64ToBytes(cfg.senderCertPublicKey);
    const parsed = verifySenderCertificate({
      certBytes,
      pinnedCertPublicKey: pinnedPub,
      expectedServerId: cfg.serverId,
      nowMs: now,
    });
    this.cachedCert = { bytes: certBytes, expiresAtMs: parsed.expiresAtMs, serverId: cfg.serverId };
    return certBytes;
  }

  private async getUserCapabilitiesMap(userId: string): Promise<Map<string, DeviceSealedCapabilityDto>> {
    const now = this.clock();
    const hit = this.capCache.get(userId);
    if (hit && now - hit.at < CAPABILITY_CACHE_TTL_MS) return hit.caps;
    const list = await this.deps.api.getUserCapabilities(userId);
    const caps = new Map<string, DeviceSealedCapabilityDto>();
    for (const item of list) caps.set(item.deviceId, item);
    this.capCache.set(userId, { at: now, caps });
    return caps;
  }

  async trySealForDevice(
    targetUserId: string,
    targetDeviceId: string,
    innerMessageType: number,
    signalCiphertext: Uint8Array,
    skipDeviceAccessKeyCheck = false,
  ): Promise<{ sealedBase64: string; accessKeyBase64: string | null } | null> {
    const cfg = this.deps.getServerConfig();
    if (!cfg || !cfg.serverId || !cfg.senderCertPublicKey) return null;

    const caps = await this.getUserCapabilitiesMap(targetUserId);
    const cap = caps.get(targetDeviceId);
    if (!cap || !cap.sealedSenderSupported) return null;

    let accessKeyBase64: string | null = null;
    if (!skipDeviceAccessKeyCheck && !cap.allowUnidentifiedFromAnyone) {
      accessKeyBase64 = await this.deps.store.getPeerDeliveryKey(targetDeviceId);
      if (!accessKeyBase64) return null;
    }

    const verified = await this.deps.lookupVerifiedDevice(targetUserId, targetDeviceId);
    if (!verified || !verified.active) return null;

    const certBytes = await this.getValidSenderCertificate();
    if (!certBytes) return null;

    const sealed = sealEnvelope({
      serverId: cfg.serverId,
      recipientDeviceId: targetDeviceId,
      recipientIdentityKey: verified.identityKey,
      senderCertBytes: certBytes,
      innerMessageType,
      signalCiphertext,
    });
    return { sealedBase64: bytesToBase64(sealed), accessKeyBase64 };
  }

  /** Try anonymous sealed 1:1 send; returns null when caller should fall back to identified send. */
  async trySendSealedMessage(params: {
    recipientUserId: string;
    recipientDeviceId: string;
    messageType: number;
    ciphertextBase64: string;
  }): Promise<{ envelopeId: string } | null> {
    if (!this.isConfigured()) return null;
    try {
      const sealed = await this.trySealForDevice(
        params.recipientUserId,
        params.recipientDeviceId,
        params.messageType,
        base64ToBytes(params.ciphertextBase64),
      );
      if (!sealed) return null;
      return await this.deps.api.sendSealedMessage({
        recipientUserId: params.recipientUserId,
        recipientDeviceId: params.recipientDeviceId,
        sealedBase64: sealed.sealedBase64,
        accessKeyBase64: sealed.accessKeyBase64,
      });
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        // Peer may have rotated delivery key or disabled sealed sender — invalidate cache & fall back.
        this.capCache.delete(params.recipientUserId);
        await this.deps.store.deletePeerDeliveryKey(params.recipientDeviceId);
        return null;
      }
      return null;
    }
  }

  /** Try anonymous sealed group send (includes sender own device to prevent exclusion inference). */
  async trySendSealedGroupMessage(params: {
    groupId: string;
    targets: { userId: string; deviceId: string }[];
    messageType: number;
    ciphertextBase64: string;
  }): Promise<{ deliveredCount: number } | null> {
    if (!this.isConfigured() || params.targets.length === 0) return null;
    try {
      const ctBytes = base64ToBytes(params.ciphertextBase64);
      const groupKey = await this.deps.store.getGroupDeliveryKey(params.groupId);
      const items: SealedGroupRecipientItem[] = [];
      for (const t of params.targets) {
        const sealed = await this.trySealForDevice(
          t.userId,
          t.deviceId,
          params.messageType,
          ctBytes,
          Boolean(groupKey),
        );
        // Seal only when EVERY target device supports sealed sender (dual-accept invariant).
        if (!sealed) return null;
        items.push({
          recipientDeviceId: t.deviceId,
          sealedBase64: sealed.sealedBase64,
          accessKeyBase64: groupKey ? null : sealed.accessKeyBase64,
        });
      }
      return await this.deps.api.sendSealedGroupMessage(params.groupId, {
        sealed: items,
        accessKeyBase64: groupKey,
      });
    } catch {
      return null;
    }
  }

  /** Open an inbound sealed envelope, verify its sender cert + verified device list, and check own-echo. */
  async unsealInboundEnvelope(
    env: MessageEnvelopeDto,
  ): Promise<{ envelope: MessageEnvelopeDto; isOwnGroupEcho: boolean }> {
    const cfg = this.deps.getServerConfig();
    if (!cfg || !cfg.serverId || !cfg.senderCertPublicKey) {
      throw new SealedSenderError("BAD_CERT_SIGNATURE", "No pinned senderCertPublicKey for active server");
    }
    const local = await this.deps.getLocalIdentity();
    if (!local) {
      throw new SealedSenderError("UNSEAL_FAILED", "Local identity unavailable");
    }
    const opened = unsealEnvelope({
      sealedBytes: base64ToBytes(env.ciphertextBase64),
      serverId: cfg.serverId,
      recipientDeviceId: local.deviceId,
      recipientIdentityPrivateKey: local.identityPrivateKey,
      recipientIdentityPublicKey: local.identityPublicKey,
    });
    const cert = verifySenderCertificate({
      certBytes: opened.senderCertBytes,
      pinnedCertPublicKey: base64ToBytes(cfg.senderCertPublicKey),
      expectedServerId: cfg.serverId,
      nowMs: this.clock(),
    });
    // Own-device group echo copy: drop immediately after verifying our own cert.
    const isOwnGroupEcho = Boolean(env.groupId && cert.deviceId === local.deviceId);
    if (!isOwnGroupEcho) {
      const verified = await this.deps.lookupVerifiedDevice(cert.userId, cert.deviceId);
      if (!verified || !verified.active) {
        throw new SealedSenderError("UNVERIFIED_SENDER", "Sender device is not active in verified device list");
      }
      if (!bytesEqual(normalizeIdentityKey32(verified.identityKey), cert.identityKey32)) {
        throw new SealedSenderError("IDENTITY_MISMATCH", "Sender certificate identity key does not match verified device list");
      }
    }
    return {
      envelope: {
        ...env,
        senderUserId: cert.userId,
        senderDeviceId: cert.deviceId,
        messageType: opened.innerMessageType,
        ciphertextBase64: bytesToBase64(opened.signalCiphertext),
        sealed: true,
      },
      isOwnGroupEcho,
    };
  }
}
