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
import { base64ToBytes, bytesToBase64, bytesToText, textToBytes } from "@/lib/crypto/encoding";
import type { SignalCryptoProvider, SignalCryptoStores } from "@/lib/crypto/signal-crypto-provider";
import type { SqlSignalCryptoStores } from "@/lib/crypto/sql-signal-crypto-stores";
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
import { ApiError, isDevicePendingError } from "@/lib/api/api-client";
import { isQuietDbCancel } from "@/lib/db/db-errors";

export type SealedDeliveryPolicy = "contacts" | "anyone";

/** SEC-89: thrown when a group sealed send fails with 401 because the group key was cleared/rotated. */
export class GroupDeliveryKeyRejectedError extends Error {
  readonly code = "GROUP_DELIVERY_KEY_REJECTED";
  constructor(readonly groupId: string, readonly clearedAt: number) {
    super("Group delivery key rejected; waiting for rotated key before sending sealed.");
    this.name = "GroupDeliveryKeyRejectedError";
  }
}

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
  setGroupDeliveryKey(groupId: string, keyBase64: string, updatedAt?: number): Promise<void>;
  deleteGroupDeliveryKey?(groupId: string, clearedAt?: number): Promise<void>;
  getGroupDeliveryKeyUpdatedAt?(groupId: string): Promise<number>;
  getGroupDeliveryKeyClearedAt?(groupId: string): Promise<number | null>;
}

export class InMemorySealedSenderStore implements SealedSenderStateStore {
  private ownKey: string | null = null;
  private policy: SealedDeliveryPolicy = "contacts";
  private peerKeys = new Map<string, string>();
  private groupKeys = new Map<string, string>();
  private groupKeyUpdatedAt = new Map<string, number>();
  private groupKeyClearedAt = new Map<string, number>();

  async getOwnDeliveryKey() { return this.ownKey; }
  async setOwnDeliveryKey(k: string) { this.ownKey = k; }
  async getPolicy() { return this.policy; }
  async setPolicy(p: SealedDeliveryPolicy) { this.policy = p; }
  async getPeerDeliveryKey(id: string) { return this.peerKeys.get(id) ?? null; }
  async setPeerDeliveryKey(id: string, k: string) { this.peerKeys.set(id, k); }
  async deletePeerDeliveryKey(id: string) { this.peerKeys.delete(id); }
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

function to33ByteDjbKey(key: Uint8Array): Uint8Array {
  if (key.length === 33 && key[0] === 0x05) return key;
  if (key.length === 32) {
    const out = new Uint8Array(33);
    out[0] = 0x05;
    out.set(key, 1);
    return out;
  }
  return key;
}

function overlayRemoteIdentity(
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

export class SealedSenderService {
  private readonly clock: () => number;
  private cachedCert: { bytes: Uint8Array; expiresAtMs: number; serverId: string } | null = null;
  private cachedLibSignalCert: { bytes: Uint8Array; expiresAtMs: number; serverId: string } | null = null;
  private capCache = new Map<string, { at: number; caps: Map<string, DeviceSealedCapabilityDto> }>();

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
    if (this.deps.isDevicePending) {
      try {
        if (await this.deps.isDevicePending()) return;
      } catch (e) {
        if (isQuietDbCancel(e)) return;
      }
    }
    let keyB64: string;
    let policy: SealedDeliveryPolicy;
    try {
      keyB64 = await this.getOwnDeliveryKeyBase64();
      policy = await this.deps.store.getPolicy();
    } catch (e) {
      if (isQuietDbCancel(e)) return;
      throw e;
    }
    const hashB64 = bytesToBase64(hashDeliveryAccessKey(base64ToBytes(keyB64)));
    try {
      await this.deps.api.updateDeliveryAccess({
        deliveryAccessKeyHashBase64: hashB64,
        allowUnidentifiedFromAnyone: policy === "anyone",
        sealedSenderSupported: true,
      });
    } catch (e) {
      if (isDevicePendingError(e)) return;
      throw e;
    }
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

  /** Clear in-memory sender certs and capability cache on sign-out / duress wipe. */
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
    const trustRoot = base64ToBytes(cfg.libSignalTrustRootPublicKey);
    const info = await ls.provider.validateSenderCertificate(certBytes, trustRoot, now);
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
          params.groupId,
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
    } catch (e) {
      // SEC-89: if a group delivery key was rejected (401 after removal/leave clear),
      // mark it cleared and throw so caller queues the message instead of downgrading to identified.
      const hadKey = (await this.deps.store.getGroupDeliveryKey(params.groupId)) !== null;
      const clearedAt = await this.getGroupDeliveryKeyClearedAt(params.groupId);
      if (e instanceof ApiError && e.status === 401 && (hadKey || clearedAt !== null)) {
        const at = clearedAt ?? this.clock();
        await this.clearGroupDeliveryKey(params.groupId, at);
        throw new GroupDeliveryKeyRejectedError(params.groupId, at);
      }
      return null;
    }
  }

  /** Open an inbound sealed envelope, verify its sender cert + verified device list, and check own-echo. */
  async unsealInboundEnvelope(
    env: MessageEnvelopeDto,
  ): Promise<{ envelope: MessageEnvelopeDto; isOwnGroupEcho: boolean; decryptedPlaintext?: string }> {
    const cfg = this.deps.getServerConfig();
    const local = await this.deps.getLocalIdentity();
    if (!local) {
      throw new SealedSenderError("UNSEAL_FAILED", "Local identity unavailable");
    }
    if (this.useLibSignal()) {
      const ls = this.deps.libSignal!;
      const trustRoot = base64ToBytes(cfg!.libSignalTrustRootPublicKey!);
      const sealedBytes = base64ToBytes(env.ciphertextBase64);
      let dec;
      try {
        dec = await ls.provider.sealedSenderDecryptMessage(
          ls.stores,
          local.deviceId,
          1,
          trustRoot,
          this.clock(),
          sealedBytes,
        );
      } catch (e) {
        const msg = (e instanceof Error ? e.message : String(e)).toLowerCase();
        if (env.groupId && (msg.includes("self-sent") || msg.includes("selfsend"))) {
          return { envelope: env, isOwnGroupEcho: true };
        }
        if (
          env.groupId &&
          (msg.includes("no sender key") ||
            (msg.includes("sender key") && msg.includes("not found")) ||
            msg.includes("missing sender key") ||
            msg.includes("invalid key") ||
            msg.includes("session not found") ||
            msg.includes("no session"))
        ) {
          throw new SealedSenderError("MISSING_SENDER_KEY", "Missing Sender Key for sealed group message");
        }
        if (msg.includes("certificate") || msg.includes("expired")) {
          throw new SealedSenderError("BAD_CERT_SIGNATURE", e instanceof Error ? e.message : String(e));
        }
        throw new SealedSenderError("UNSEAL_FAILED", e instanceof Error ? e.message : String(e));
      }
      const senderDeviceId = dec.senderUuid;
      const senderUserId = dec.senderE164 ?? "";
      const isOwnGroupEcho = Boolean(env.groupId && senderDeviceId === local.deviceId);
      if (!isOwnGroupEcho) {
        const verified = await this.deps.lookupVerifiedDevice(senderUserId, senderDeviceId);
        if (!verified || !verified.active) {
          throw new SealedSenderError("UNVERIFIED_SENDER", "Sender device is not active in verified device list");
        }
        if (
          dec.senderIdentityKey &&
          !bytesEqual(normalizeIdentityKey32(verified.identityKey), normalizeIdentityKey32(dec.senderIdentityKey))
        ) {
          throw new SealedSenderError("IDENTITY_MISMATCH", "Sender certificate identity key does not match verified device list");
        }
      }
      return {
        envelope: {
          ...env,
          senderUserId,
          senderDeviceId,
          messageType: env.groupId ? 4 : dec.ciphertextMessageType,
          ciphertextBase64: "",
          sealed: true,
        },
        isOwnGroupEcho,
        decryptedPlaintext: bytesToText(dec.plaintext),
      };
    }
    if (!cfg || !cfg.serverId || !cfg.senderCertPublicKey) {
      throw new SealedSenderError("BAD_CERT_SIGNATURE", "No pinned senderCertPublicKey for active server");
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
