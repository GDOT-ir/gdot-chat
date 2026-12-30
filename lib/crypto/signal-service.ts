import { devWarn } from "@/lib/ui/logger";
import type { DevicesApi } from "@/lib/api/devices-api";
import { ApiError, isDevicePendingError } from "@/lib/api/api-client";
import type { PreKeyBundleDto } from "@/lib/api/api-types";
import type { IIdentityStore } from "@/lib/db/identity-store";
import { isQuietDbCancel } from "@/lib/db/db-errors";
import type { ISessionStore } from "@/lib/db/session-store";

import { base64ToBytes, bytesToBase64 } from "./encoding";
import type { ICryptoEngine } from "./libsignal-adapter";
import {
  clearFreshRegistrationPreKeys,
  getFreshRegistrationPreKeys,
  hasFreshRegistrationPreKeys,
  markFreshRegistrationServerLow,
} from "./fresh-registration-prekeys";
import { LocalIdentityUnusableError, type PreKeyManager } from "./pre-key-manager";
import {
  protocolAddressId,
  sessionStoreKey,
} from "./signal-address";
import type { SendPayload } from "./types";
import { UnverifiedDeviceError, UnverifiedSenderError } from "@/lib/identity/peer-directory";

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export class IdentityKeyChangedError extends Error {
  readonly peerUserId: string;

  constructor(peerUserId: string, message?: string) {
    super(
      message ??
        "This contact's safety number changed. Verify it before sending.",
    );
    this.name = "IdentityKeyChangedError";
    this.peerUserId = peerUserId;
  }
}

/**
 * Step 9 device gate (PeerDirectory): only ACTIVE devices of a verified, MIK-pinned device list
 * receive ciphertext, and their Signal identity key must be the one that list binds to them.
 */
export type DeviceGate = {
  requireSendable(userId: string, deviceId: string): Promise<Uint8Array>;
  verifySender(
    userId: string,
    deviceId: string,
  ): Promise<{ ok: true; identityKey: Uint8Array } | { ok: false; reason: "unknown_device" | "unavailable" }>;
};

export class SignalService {
  private gate: DeviceGate | null = null;

  /** Turn on verified-device-list enforcement (app + harness; unit tests may leave it off). */
  setDeviceGate(gate: DeviceGate | null): void {
    this.gate = gate;
  }

  constructor(
    private readonly crypto: ICryptoEngine,
    private readonly identityStore: IIdentityStore,
    private readonly devicesApi: DevicesApi,
    private readonly preKeyManager: PreKeyManager,
    private readonly sessionStore: ISessionStore,
    private readonly options?: { isDevicePending?: () => Promise<boolean> },
  ) {}

  async ensureSession(peerUserId: string, peerDeviceId: string): Promise<void> {
    if (this.gate) {
      await this.ensureVerifiedSession(peerUserId, peerDeviceId, this.gate);
      return;
    }
    const trust = await this.getIdentityTrust(peerUserId, peerDeviceId);
    if (trust.keyChanged) {
      throw new IdentityKeyChangedError(peerUserId);
    }

    const addr = protocolAddressId(peerUserId, peerDeviceId);
    const hasSession = await this.crypto.hasSession(addr);
    if (hasSession) {
      return;
    }
    const bundle = await this.fetchBundleWithReplenish(peerUserId, peerDeviceId);
    await this.ingestBundleIdentity(peerUserId, peerDeviceId, bundle);
    if ((await this.getIdentityTrust(peerUserId, peerDeviceId)).keyChanged) {
      throw new IdentityKeyChangedError(peerUserId);
    }
    await this.crypto.ensureSession(addr, bundle);
  }

  async encryptOutgoing(
    peerUserId: string,
    peerDeviceId: string,
    plaintext: string,
  ): Promise<SendPayload> {
    if (!this.gate) {
      const trust = await this.getIdentityTrust(peerUserId, peerDeviceId);
      if (trust.keyChanged) {
        throw new IdentityKeyChangedError(peerUserId);
      }
    }
    await this.ensureSession(peerUserId, peerDeviceId);
    const addr = protocolAddressId(peerUserId, peerDeviceId);
    let result;
    try {
      result = await this.crypto.encrypt(addr, plaintext);
    } catch (e) {
      const msg = (e instanceof Error ? e.message : String(e)).toLowerCase();
      if (msg.includes("session") && (msg.includes("not found") || msg.includes("no session"))) {
        await this.ensureSession(peerUserId, peerDeviceId);
        result = await this.crypto.encrypt(addr, plaintext);
      } else {
        throw e;
      }
    }
    if (result.ciphertext.length === 0) {
      throw new Error("Encryption produced empty ciphertext");
    }
    return {
      recipientUserId: peerUserId,
      recipientDeviceId: peerDeviceId,
      messageType: result.messageType,
      ciphertextBase64: bytesToBase64(result.ciphertext),
    };
  }

  async decryptIncoming(
    senderUserId: string,
    senderDeviceId: string,
    messageType: 2 | 3,
    ciphertext: Uint8Array,
  ): Promise<string> {
    const addr = protocolAddressId(senderUserId, senderDeviceId);
    if (!this.gate) return this.crypto.decrypt(addr, ciphertext, messageType);
    const v = await this.gate.verifySender(senderUserId, senderDeviceId);
    if (!v.ok) {
      throw new UnverifiedSenderError(senderUserId, senderDeviceId, v.reason === "unavailable", v.reason);
    }
    await this.alignVerifiedIdentity(senderUserId, senderDeviceId, v.identityKey, { dropSession: false });
    let plaintext: string | null = null;
    let failure: unknown = null;
    try {
      plaintext = await this.crypto.decrypt(addr, ciphertext, messageType);
    } catch (e) {
      failure = e;
    }
    // A PreKey message carries the sender's identity key; it must be the verified one.
    const after = await this.identityStore.getRemoteIdentity(addr);
    if (after && !bytesEqual(after.identityKeyPublic, v.identityKey)) {
      await this.alignVerifiedIdentity(senderUserId, senderDeviceId, v.identityKey, { dropSession: true });
      throw new UnverifiedSenderError(senderUserId, senderDeviceId, false, "identity_key_mismatch");
    }
    if (failure !== null) throw failure;
    return plaintext as string;
  }

  /** Stored identity for the device := the key the verified list binds to it (never "changed"). */
  private async alignVerifiedIdentity(
    peerUserId: string,
    peerDeviceId: string,
    verifiedKey: Uint8Array,
    opts: { dropSession: boolean },
  ): Promise<void> {
    const storeKey = protocolAddressId(peerUserId, peerDeviceId);
    const existing = await this.identityStore.getRemoteIdentity(storeKey);
    if (existing && bytesEqual(existing.identityKeyPublic, verifiedKey)) {
      if (existing.keyChanged) await this.identityStore.setKeyChanged(storeKey, false);
      return;
    }
    if (existing || opts.dropSession) {
      await this.sessionStore.delete(sessionStoreKey(peerUserId, peerDeviceId));
      await this.sessionStore.delete(storeKey);
    }
    await this.identityStore.saveRemoteIdentity({
      peerUserId: storeKey,
      peerDeviceId,
      identityKeyPublic: verifiedKey,
      safetyNumber: "",
      verified: existing?.verified ?? false,
      keyChanged: false,
      lastSeenKeyFingerprint: bytesToBase64(verifiedKey),
    });
  }

  private async ensureVerifiedSession(peerUserId: string, peerDeviceId: string, gate: DeviceGate): Promise<void> {
    const verifiedKey = await gate.requireSendable(peerUserId, peerDeviceId);
    await this.alignVerifiedIdentity(peerUserId, peerDeviceId, verifiedKey, { dropSession: false });
    const addr = protocolAddressId(peerUserId, peerDeviceId);
    if (await this.crypto.hasSession(addr)) return;
    const bundle = await this.fetchBundleWithReplenish(peerUserId, peerDeviceId);
    if (!bytesEqual(base64ToBytes(bundle.identityKeyPublicBase64), verifiedKey)) {
      // The server handed out a key the contact's signed list does not contain (ghost / MITM).
      throw new UnverifiedDeviceError(peerUserId, peerDeviceId, "identity_key_mismatch");
    }
    await this.crypto.ensureSession(addr, bundle);
  }

  async getSafetyNumber(
    peerUserId: string,
    peerDeviceId: string,
  ): Promise<string> {
    const local = await this.identityStore.getLocalIdentity();
    const remoteKey = protocolAddressId(peerUserId, peerDeviceId);
    const remote =
      (await this.identityStore.getRemoteIdentity(remoteKey)) ??
      (await this.identityStore.getRemoteIdentity(peerUserId));
    if (!local || !remote) return "—";
    return this.crypto.computeSafetyNumber(
      local.identityKeyPublic,
      remote.identityKeyPublic,
      local.userId,
      peerUserId,
    );
  }

  async getIdentityTrust(
    peerUserId: string,
    peerDeviceId?: string,
  ): Promise<{
    keyChanged: boolean;
    verified: boolean;
    hasRemote: boolean;
  }> {
    const remote =
      peerDeviceId != null
        ? ((await this.identityStore.getRemoteIdentity(
            protocolAddressId(peerUserId, peerDeviceId),
          )) ??
          (await this.identityStore.getRemoteIdentity(peerUserId)))
        : await this.identityStore.getRemoteIdentity(peerUserId);
    if (!remote) {
      return { keyChanged: false, verified: false, hasRemote: false };
    }
    return {
      keyChanged: remote.keyChanged,
      verified: remote.verified,
      hasRemote: true,
    };
  }

  /**
   * Persist a new peer identity key as untrusted and clear the Signal session.
   * Call when a pre-key bundle or protocol store reports a different key.
   */
  async handleIdentityKeyChange(
    peerUserId: string,
    peerDeviceId: string,
    newPublicKey: Uint8Array,
  ): Promise<"ok" | "changed"> {
    const storeKey = protocolAddressId(peerUserId, peerDeviceId);
    const existing =
      (await this.identityStore.getRemoteIdentity(storeKey)) ??
      (await this.identityStore.getRemoteIdentity(peerUserId));
    if (existing && bytesEqual(existing.identityKeyPublic, newPublicKey)) {
      if (existing.keyChanged) return "changed";
      return "ok";
    }

    const fingerprint = bytesToBase64(newPublicKey);
    await this.sessionStore.delete(sessionStoreKey(peerUserId, peerDeviceId));
    await this.sessionStore.delete(storeKey);
    await this.sessionStore.delete(peerUserId);
    await this.identityStore.saveRemoteIdentity({
      peerUserId: storeKey,
      peerDeviceId,
      identityKeyPublic: newPublicKey,
      safetyNumber: "",
      verified: false,
      keyChanged: existing !== null,
      lastSeenKeyFingerprint: fingerprint,
    });

    // First time we see a key is not a "change".
    if (!existing) return "ok";
    return "changed";
  }

  /** User acknowledged the new identity key (optionally after verifying safety number). */
  async acceptNewIdentityKey(
    peerUserId: string,
    opts?: { markVerified?: boolean; peerDeviceId?: string },
  ): Promise<void> {
    const storeKey =
      opts?.peerDeviceId != null
        ? protocolAddressId(peerUserId, opts.peerDeviceId)
        : peerUserId;
    const remote =
      (await this.identityStore.getRemoteIdentity(storeKey)) ??
      (await this.identityStore.getRemoteIdentity(peerUserId));
    if (!remote) {
      throw new Error("No remote identity to accept");
    }
    if (opts?.peerDeviceId) {
      await this.sessionStore.delete(
        sessionStoreKey(peerUserId, opts.peerDeviceId),
      );
      await this.sessionStore.delete(opts.peerDeviceId + ".1");
      await this.sessionStore.delete(storeKey);
      this.crypto.clearCache?.();
    } else {
      await this.sessionStore.delete(`${peerUserId}.1`);
      await this.sessionStore.delete(peerUserId);
    }
    await this.identityStore.saveRemoteIdentity({
      ...remote,
      keyChanged: false,
      verified: opts?.markVerified ?? false,
    });
  }

  private async ingestBundleIdentity(
    peerUserId: string,
    peerDeviceId: string,
    bundle: PreKeyBundleDto,
  ): Promise<void> {
    const newKey = base64ToBytes(bundle.identityKeyPublicBase64);
    await this.handleIdentityKeyChange(peerUserId, peerDeviceId, newKey);
  }

  private async fetchBundleWithReplenish(
    peerUserId: string,
    peerDeviceId: string,
  ): Promise<PreKeyBundleDto> {
    try {
      return await this.devicesApi.getPreKeyBundle(peerUserId, peerDeviceId);
    } catch (e) {
      if (e instanceof ApiError && e.status === 428) {
        throw new Error(
          "Recipient has no pre-keys left. Ask them to open Gdot Chat.",
        );
      }
      throw e;
    }
  }

  private preKeyLowSignals = 0;
  private startupPreKeyCheck: Promise<void> | null = null;

  /** Call after login/unlock so this device can receive new sessions. */
  async replenishLocalPreKeysIfNeeded(): Promise<void> {
    // A server notification or another mandatory upload: always publish fresh prekeys.
    return this.runPreKeyReplenishment(false);
  }

  /** The server reported that this device's prekeys are low. */
  async handlePreKeysLow(): Promise<void> {
    this.preKeyLowSignals++;
    markFreshRegistrationServerLow();
    return this.runPreKeyReplenishment(false);
  }

  /** Startup: skip only the redundant upload right after a fresh registration with enough prekeys. */
  async replenishLocalPreKeysOnStartup(): Promise<void> {
    if (this.startupPreKeyCheck) return this.startupPreKeyCheck;
    const task = this.runPreKeyReplenishment(true).finally(() => {
      this.startupPreKeyCheck = null;
    });
    this.startupPreKeyCheck = task;
    return task;
  }

  private async runPreKeyReplenishment(startup: boolean): Promise<void> {
    // SEC-26: pending devices cannot upload prekeys until activated; skip before generating keys.
    if (this.options?.isDevicePending) {
      try {
        if (await this.options.isDevicePending()) return;
      } catch (e) {
        if (isQuietDbCancel(e)) return;
      }
    }
    const run = async () => {
      const lowBefore = this.preKeyLowSignals;
      let deviceId: string | undefined;
      if (startup && typeof this.preKeyManager.getStartupPreKeyDecision === "function") {
        const decision = await this.preKeyManager.getStartupPreKeyDecision();
        deviceId = decision.deviceId;
        if (decision.skip && lowBefore === this.preKeyLowSignals) {
          if (deviceId) {
            const fresh = getFreshRegistrationPreKeys(deviceId);
            if (!fresh?.serverLow) {
              clearFreshRegistrationPreKeys(deviceId);
              return;
            }
          }
        }
      }
      try {
        await this.preKeyManager.replenishOneTimePreKeys();
      } catch (e) {
        if (deviceId) {
          const fresh = getFreshRegistrationPreKeys(deviceId);
          if (fresh) fresh.serverLow = true;
        }
        throw e;
      }
      if (deviceId) clearFreshRegistrationPreKeys(deviceId);
      else if (hasFreshRegistrationPreKeys()) {
        try {
          const local = await this.identityStore.getLocalIdentity();
          if (local) clearFreshRegistrationPreKeys(local.deviceId);
        } catch {
          // The upload succeeded. If the marker remains, the next startup only rechecks counts.
        }
      }
    };
    try {
      await run();
    } catch (first) {
      if (isQuietDbCancel(first) || isDevicePendingError(first)) return;
      // GC-17: no identity key — a retry fails the same way; the unlock self-check handles it.
      if (first instanceof LocalIdentityUnusableError) throw first;
      devWarn(
        "[SignalService] pre-key replenish failed; retrying once",
        first instanceof Error ? first.message : first,
      );
      try {
        await run();
      } catch (second) {
        if (isQuietDbCancel(second) || isDevicePendingError(second)) return;
        throw second;
      }
    }
  }
}
