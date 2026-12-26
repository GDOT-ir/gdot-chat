/**
 * Sealed Sender client manager.
 * Cohesive types, group-send policy, and inbound unsealing live under ./sealed-sender/*.
 */
import { base64ToBytes, bytesToBase64, textToBytes } from "@/lib/crypto/encoding";
import {
  DELIVERY_ACCESS_KEY_BYTES,
  SealedSenderError,
  generateDeliveryAccessKey,
  hashDeliveryAccessKey,
  sealEnvelope,
  verifySenderCertificate,
} from "@/lib/crypto/sealed-sender";
import type { MessageEnvelopeDto } from "@/lib/api/api-types";
import type { DeviceSealedCapabilityDto } from "@/lib/api/sealed-sender-api";
import { ApiError, isDevicePendingError } from "@/lib/api/api-client";
import { isQuietDbCancel } from "@/lib/db/db-errors";

import { sendSealedGroupMessageStrict } from "./sealed-sender/group-send";
import {
  CAPABILITY_CACHE_TTL_MS,
  CERT_REFRESH_MARGIN_MS,
  GroupDeliveryKeyRejectedError,
  GroupSealedSendPendingError,
  InMemorySealedSenderStore,
  PeerSealedDeliveryPendingError,
  overlayRemoteIdentity,
  type GroupSealedPendingReason,
  type LocalSealedIdentity,
  type PeerSealedDeliveryReason,
  type SealedDeliveryPolicy,
  type SealedSenderServiceDeps,
  type SealedSenderStateStore,
  type SealedServerConfig,
} from "./sealed-sender/types";
import { unsealInboundEnvelopeImpl } from "./sealed-sender/unseal";

export {
  GroupDeliveryKeyRejectedError,
  GroupSealedSendPendingError,
  InMemorySealedSenderStore,
  PeerSealedDeliveryPendingError,
  type GroupSealedPendingReason,
  type LocalSealedIdentity,
  type PeerSealedDeliveryReason,
  type SealedDeliveryPolicy,
  type SealedSenderServiceDeps,
  type SealedSenderStateStore,
  type SealedServerConfig,
};

export class SealedSenderService {
  private readonly clock: () => number;
  private cachedCert: { bytes: Uint8Array; expiresAtMs: number; serverId: string } | null = null;
  private cachedLibSignalCert: { bytes: Uint8Array; expiresAtMs: number; serverId: string } | null = null;
  private capCache = new Map<string, { at: number; caps: Map<string, DeviceSealedCapabilityDto> }>();
  private onPeerDeliveryKeyAvailable: ((deviceId: string) => void) | null = null;
  private onOwnDeliveryKeyRotated: ((newKeyBase64: string) => void | Promise<unknown>) | null = null;

  constructor(private readonly deps: SealedSenderServiceDeps) {
    this.clock = deps.clock ?? (() => Date.now());
  }

  private useLibSignal(): boolean {
    const cfg = this.deps.getServerConfig();
    return Boolean(this.deps.libSignal && cfg && cfg.serverId && cfg.libSignalTrustRootPublicKey);
  }

  isConfigured(): boolean {
    const cfg = this.deps.getServerConfig();
    return Boolean(
      cfg &&
      cfg.serverId &&
      ((this.deps.libSignal && cfg.libSignalTrustRootPublicKey) || cfg.senderCertPublicKey),
    );
  }

  async ensureRegistered(): Promise<void> {
    if (!this.isConfigured()) return;
    if (this.deps.isDevicePending) {
      try {
        if (await this.deps.isDevicePending()) return;
      } catch (e) {
        if (isQuietDbCancel(e)) return;
        throw e;
      }
    }
    let key: string | null;
    let policy: SealedDeliveryPolicy;
    try {
      key = await this.deps.store.getOwnDeliveryKey();
      if (!key) {
        key = bytesToBase64(generateDeliveryAccessKey());
        await this.deps.store.setOwnDeliveryKey(key);
      }
      policy = await this.deps.store.getPolicy();
    } catch (e) {
      if (isQuietDbCancel(e)) return;
      throw e;
    }
    const hashB64 = bytesToBase64(hashDeliveryAccessKey(base64ToBytes(key)));
    try {
      await this.deps.api.updateDeliveryAccess({
        deliveryAccessKeyHashBase64: hashB64,
        allowUnidentifiedFromAnyone: policy === "anyone",
        sealedSenderSupported: true,
      });
    } catch (e) {
      if (isDevicePendingError(e) || isQuietDbCancel(e)) return;
      throw e;
    }
  }

  async getOwnDeliveryKeyBase64(): Promise<string> {
    let key = await this.deps.store.getOwnDeliveryKey();
    if (!key) {
      key = bytesToBase64(generateDeliveryAccessKey());
      await this.deps.store.setOwnDeliveryKey(key);
    }
    return key;
  }

  async getPolicy(): Promise<SealedDeliveryPolicy> {
    return this.deps.store.getPolicy();
  }

  async setPolicy(policy: SealedDeliveryPolicy): Promise<void> {
    await this.deps.store.setPolicy(policy);
    if (this.isConfigured()) {
      const key = await this.getOwnDeliveryKeyBase64();
      const hashB64 = bytesToBase64(hashDeliveryAccessKey(base64ToBytes(key)));
      await this.deps.api.updateDeliveryAccess({
        deliveryAccessKeyHashBase64: hashB64,
        allowUnidentifiedFromAnyone: policy === "anyone",
        sealedSenderSupported: true,
      });
    }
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
    if (this.onOwnDeliveryKeyRotated) {
      try {
        const result = this.onOwnDeliveryKeyRotated(fresh);
        if (result && typeof (result as Promise<unknown>).catch === "function") {
          void (result as Promise<unknown>).catch(() => undefined);
        }
      } catch {
        // Key rotation already succeeded; downstream broadcast/sync errors must not fail it.
      }
    }
    return fresh;
  }

  /** GAP-1: register a listener fired right after our own delivery key is rotated and published. */
  setOnOwnDeliveryKeyRotated(
    cb: ((newKeyBase64: string) => void | Promise<unknown>) | null,
  ): void {
    this.onOwnDeliveryKeyRotated = cb;
  }

  /**
   * GAP-2: collect valid 16-byte delivery keys for our active own devices (always including
   * localDeviceId plus any other active own device whose key was synced into
   * sealed_sender_delivery_keys). Capped at maxDevices (default 8).
   */
  async getOwnDevicesDeliveryKeys(
    activeDeviceIds: readonly string[],
    localDeviceId: string,
    maxDevices = 8,
  ): Promise<{ deviceId: string; dk: string }[]> {
    const out: { deviceId: string; dk: string }[] = [];
    const seen = new Set<string>();
    const ownDk = await this.getOwnDeliveryKeyBase64();
    if (localDeviceId) {
      out.push({ deviceId: localDeviceId, dk: ownDk });
      seen.add(localDeviceId);
    }
    for (const rawId of activeDeviceIds) {
      if (out.length >= maxDevices) break;
      const id = rawId.trim();
      if (!id || seen.has(id)) continue;
      const dk = await this.deps.store.getPeerDeliveryKey(id);
      if (!dk) continue;
      try {
        if (base64ToBytes(dk).length !== DELIVERY_ACCESS_KEY_BYTES) continue;
      } catch {
        continue;
      }
      out.push({ deviceId: id, dk });
      seen.add(id);
    }
    return out;
  }

  /** SEC-91: register a listener fired whenever a valid peer delivery key is learned or updated. */
  setOnPeerDeliveryKeyAvailable(cb: ((deviceId: string) => void) | null): void {
    this.onPeerDeliveryKeyAvailable = cb;
  }

  /**
   * Store an authenticated peer device's 16-byte delivery access key using newest-wins semantics.
   * Returns true if stored (and triggers onPeerDeliveryKeyAvailable); false if invalid or stale.
   */
  async rememberPeerDeliveryKey(
    deviceId: string,
    keyBase64: string,
    updatedAt?: number,
  ): Promise<boolean> {
    if (!deviceId || typeof keyBase64 !== "string") return false;
    try {
      const raw = base64ToBytes(keyBase64);
      if (raw.length !== DELIVERY_ACCESS_KEY_BYTES) return false;
      if (updatedAt !== undefined) {
        if (!Number.isFinite(updatedAt) || updatedAt <= 0) return false;
        const prev = (await this.deps.store.getPeerDeliveryKeyUpdatedAt?.(deviceId)) ?? 0;
        const existingKey = await this.deps.store.getPeerDeliveryKey(deviceId);
        if (existingKey && updatedAt <= prev) return false;
      }
      await this.deps.store.setPeerDeliveryKey(deviceId, keyBase64, updatedAt ?? this.clock());
      this.onPeerDeliveryKeyAvailable?.(deviceId);
      return true;
    } catch {
      return false;
    }
  }

  async getPeerDeliveryKey(deviceId: string): Promise<string | null> {
    return this.deps.store.getPeerDeliveryKey(deviceId);
  }

  async getGroupDeliveryKey(groupId: string): Promise<string | null> {
    return this.deps.store.getGroupDeliveryKey(groupId);
  }

  async getGroupDeliveryKeyUpdatedAt(groupId: string): Promise<number> {
    return (await this.deps.store.getGroupDeliveryKeyUpdatedAt?.(groupId)) ?? 0;
  }

  async getGroupDeliveryKeyClearedAt(groupId: string): Promise<number | null> {
    return (await this.deps.store.getGroupDeliveryKeyClearedAt?.(groupId)) ?? null;
  }

  async clearGroupDeliveryKey(groupId: string, clearedAt?: number): Promise<void> {
    await this.deps.store.deleteGroupDeliveryKey?.(groupId, clearedAt ?? this.clock());
  }

  async setAndPublishGroupDeliveryKey(groupId: string, keyBase64: string, updatedAt: number): Promise<void> {
    const raw = base64ToBytes(keyBase64);
    if (raw.length !== DELIVERY_ACCESS_KEY_BYTES) {
      throw new Error("Group delivery access key must be 16 bytes");
    }
    if (this.isConfigured()) {
      const hashB64 = bytesToBase64(hashDeliveryAccessKey(raw));
      await this.deps.api.updateGroupDeliveryAccess(groupId, hashB64);
    }
    await this.deps.store.setGroupDeliveryKey(groupId, keyBase64, updatedAt);
  }

  async rememberGroupDeliveryKey(groupId: string, keyBase64: string, updatedAt?: number): Promise<void> {
    try {
      const raw = base64ToBytes(keyBase64);
      if (raw.length !== DELIVERY_ACCESS_KEY_BYTES) return;
      if (updatedAt !== undefined) {
        const prev = (await this.deps.store.getGroupDeliveryKeyUpdatedAt?.(groupId)) ?? 0;
        if (updatedAt <= prev) return;
      }
      await this.deps.store.setGroupDeliveryKey(groupId, keyBase64, updatedAt);
    } catch {
      // Ignore malformed peer key.
    }
  }

  async ensureGroupDeliveryKey(groupId: string): Promise<string | null> {
    const existing = await this.deps.store.getGroupDeliveryKey(groupId);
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

  async refreshUserCapabilities(userId: string): Promise<Map<string, DeviceSealedCapabilityDto>> {
    this.capCache.delete(userId);
    return this.getUserCapabilitiesMap(userId);
  }

  resetMemory(): void {
    this.cachedCert = null;
    this.cachedLibSignalCert = null;
    this.capCache.clear();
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
    const parsed = verifySenderCertificate({
      certBytes,
      pinnedCertPublicKey: base64ToBytes(cfg.senderCertPublicKey),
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

  async getValidLibSignalSenderCertificate(): Promise<Uint8Array | null> {
    const cfg = this.deps.getServerConfig();
    const ls = this.deps.libSignal;
    if (!ls || !cfg || !cfg.serverId || !cfg.libSignalTrustRootPublicKey) return null;
    const now = this.clock();
    if (
      this.cachedLibSignalCert &&
      this.cachedLibSignalCert.serverId === cfg.serverId &&
      this.cachedLibSignalCert.expiresAtMs - now > CERT_REFRESH_MARGIN_MS
    ) {
      return this.cachedLibSignalCert.bytes;
    }
    const dto = await this.deps.api.getSenderCertificate();
    if (!dto.libSignalCertificateBase64) return null;
    const certBytes = base64ToBytes(dto.libSignalCertificateBase64);
    const info = await ls.provider.validateSenderCertificate(
      certBytes,
      base64ToBytes(cfg.libSignalTrustRootPublicKey),
      now,
    );
    if (!info.valid) {
      throw new SealedSenderError("BAD_CERT_SIGNATURE", "Invalid libsignal SenderCertificate");
    }
    this.cachedLibSignalCert = { bytes: certBytes, expiresAtMs: info.expiration, serverId: cfg.serverId };
    return certBytes;
  }

  async trySealForDevice(
    targetUserId: string,
    targetDeviceId: string,
    innerMessageType: number,
    signalCiphertext: Uint8Array,
    skipDeviceAccessKeyCheck = false,
    groupId?: string | null,
  ): Promise<{ sealedBase64: string; accessKeyBase64: string | null } | null> {
    const cfg = this.deps.getServerConfig();
    if (!cfg || !cfg.serverId) return null;

    const caps = await this.getUserCapabilitiesMap(targetUserId);
    const cap = caps.get(targetDeviceId);
    if (!cap || !cap.sealedSenderSupported) return null;

    let accessKeyBase64: string | null = null;
    if (!skipDeviceAccessKeyCheck && !cap.allowUnidentifiedFromAnyone) {
      accessKeyBase64 = await this.deps.store.getPeerDeliveryKey(targetDeviceId);
      if (!accessKeyBase64) return null;
    }

    const local = await this.deps.getLocalIdentity();
    let targetIdentityKey: Uint8Array | null = null;
    if (local && targetDeviceId === local.deviceId) {
      targetIdentityKey = local.identityPublicKey;
    } else {
      const verified = await this.deps.lookupVerifiedDevice(targetUserId, targetDeviceId);
      if (!verified || !verified.active) return null;
      targetIdentityKey = verified.identityKey;
    }

    if (this.useLibSignal() && local) {
      const ls = this.deps.libSignal!;
      const certBytes = await this.getValidLibSignalSenderCertificate();
      if (!certBytes) return null;
      const overlaid = overlayRemoteIdentity(ls.stores, targetDeviceId, targetIdentityKey);
      const sealed = await ls.provider.sealedSenderEncrypt(
        overlaid,
        { name: targetDeviceId, deviceId: 1 },
        local.deviceId,
        1,
        certBytes,
        { type: innerMessageType, body: signalCiphertext },
        groupId ? { groupId: textToBytes(groupId) } : undefined,
      );
      return { sealedBase64: bytesToBase64(sealed), accessKeyBase64 };
    }

    if (!cfg.senderCertPublicKey) return null;
    const certBytes = await this.getValidSenderCertificate();
    if (!certBytes) return null;

    const sealed = sealEnvelope({
      serverId: cfg.serverId,
      recipientDeviceId: targetDeviceId,
      recipientIdentityKey: targetIdentityKey,
      senderCertBytes: certBytes,
      innerMessageType,
      signalCiphertext,
    });
    return { sealedBase64: bytesToBase64(sealed), accessKeyBase64 };
  }

  /**
   * SEC-91: strict anonymous sealed 1:1 / own-device send.
   * Returns null ONLY when sealed sender is explicitly unconfigured/disabled.
   */
  async sendSealedMessageOrThrow(params: {
    recipientUserId: string;
    recipientDeviceId: string;
    messageType: number;
    ciphertextBase64: string;
    allowRefreshOn401?: boolean;
  }): Promise<{ envelopeId: string } | null> {
    if (!this.isConfigured()) return null;
    const attempt = async (): Promise<{ envelopeId: string }> => {
      let caps: Map<string, DeviceSealedCapabilityDto>;
      try {
        caps = await this.getUserCapabilitiesMap(params.recipientUserId);
      } catch (e) {
        if (isQuietDbCancel(e)) throw e;
        throw new PeerSealedDeliveryPendingError("capability_unavailable", params.recipientUserId, params.recipientDeviceId, e instanceof Error ? e.message : "Failed to fetch peer capabilities.");
      }
      const cap = caps.get(params.recipientDeviceId);
      if (!cap || !cap.sealedSenderSupported) {
        throw new PeerSealedDeliveryPendingError("unsupported", params.recipientUserId, params.recipientDeviceId, "Peer device does not advertise sealed sender support.");
      }
      if (!cap.allowUnidentifiedFromAnyone) {
        const peerKey = await this.deps.store.getPeerDeliveryKey(params.recipientDeviceId);
        if (!peerKey) {
          throw new PeerSealedDeliveryPendingError("missing_key_closed", params.recipientUserId, params.recipientDeviceId, "Missing peer delivery key and peer does not allow sealed delivery from anyone.");
        }
      }
      let sealed: { sealedBase64: string; accessKeyBase64: string | null } | null;
      try {
        sealed = await this.trySealForDevice(params.recipientUserId, params.recipientDeviceId, params.messageType, base64ToBytes(params.ciphertextBase64));
      } catch (e) {
        if (isQuietDbCancel(e)) throw e;
        throw new PeerSealedDeliveryPendingError("capability_unavailable", params.recipientUserId, params.recipientDeviceId, e instanceof Error ? e.message : "Failed to seal message.");
      }
      if (!sealed) {
        throw new PeerSealedDeliveryPendingError("capability_unavailable", params.recipientUserId, params.recipientDeviceId, "Peer verified device or sender certificate unavailable.");
      }
      return this.deps.api.sendSealedMessage({
        recipientUserId: params.recipientUserId,
        recipientDeviceId: params.recipientDeviceId,
        sealedBase64: sealed.sealedBase64,
        accessKeyBase64: sealed.accessKeyBase64,
      });
    };
    try {
      return await attempt();
    } catch (e) {
      if (isQuietDbCancel(e) || e instanceof PeerSealedDeliveryPendingError) throw e;
      if (e instanceof ApiError && e.status === 401) {
        this.capCache.delete(params.recipientUserId);
        await this.deps.store.deletePeerDeliveryKey(params.recipientDeviceId);
        if (params.allowRefreshOn401 !== false) {
          try {
            const refreshedCaps = await this.refreshUserCapabilities(params.recipientUserId);
            const cap = refreshedCaps.get(params.recipientDeviceId);
            const hasKey = Boolean(await this.deps.store.getPeerDeliveryKey(params.recipientDeviceId));
            if (cap?.sealedSenderSupported && (cap.allowUnidentifiedFromAnyone || hasKey)) {
              return await attempt();
            }
          } catch (retryErr) {
            if (isQuietDbCancel(retryErr) || retryErr instanceof PeerSealedDeliveryPendingError) throw retryErr;
          }
        }
        throw new PeerSealedDeliveryPendingError("key_rejected", params.recipientUserId, params.recipientDeviceId, "Peer delivery key rejected (401); waiting for valid key.");
      }
      throw new PeerSealedDeliveryPendingError("network_error", params.recipientUserId, params.recipientDeviceId, e instanceof Error ? e.message : "Sealed send failed.");
    }
  }

  /** Legacy nullable helper kept for unit compatibility. */
  async trySendSealedMessage(params: {
    recipientUserId: string;
    recipientDeviceId: string;
    messageType: number;
    ciphertextBase64: string;
  }): Promise<{ envelopeId: string } | null> {
    try {
      return await this.sendSealedMessageOrThrow({ ...params, allowRefreshOn401: false });
    } catch {
      return null;
    }
  }

  /** SEC-89 + SEC-94: strict anonymous sealed group send (never falls back when configured). */
  trySendSealedGroupMessage(params: {
    groupId: string;
    targets: { userId: string; deviceId: string }[];
    messageType: number;
    ciphertextBase64: string;
  }): Promise<{ deliveredCount: number } | null> {
    return sendSealedGroupMessageStrict(
      {
        deps: this.deps,
        clock: this.clock,
        isConfigured: () => this.isConfigured(),
        getGroupDeliveryKeyClearedAt: (gid) => this.getGroupDeliveryKeyClearedAt(gid),
        clearGroupDeliveryKey: (gid, at) => this.clearGroupDeliveryKey(gid, at),
        trySealForDevice: (u, d, t, ct, skip, gid) => this.trySealForDevice(u, d, t, ct, skip, gid),
      },
      params,
    );
  }

  unsealInboundEnvelope(env: MessageEnvelopeDto) {
    return unsealInboundEnvelopeImpl(this.deps, this.clock, this.useLibSignal(), env);
  }
}
