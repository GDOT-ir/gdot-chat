import type { KyberPreKeyDto, UploadPreKeysRequest } from "@/lib/api/api-types";
import type { DevicesApi } from "@/lib/api/devices-api";
import type { ICryptoKeyStore, StoredKyberPreKey } from "@/lib/db/crypto-key-store";
import type { IIdentityStore } from "@/lib/db/identity-store";
/**
 * Thrown when the local identity or its private key is missing/unreadable —
 * retrying won't help; the unlock self-check handles recovery.
 */
export class LocalIdentityUnusableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalIdentityUnusableError";
  }
}

import { bytesToBase64 } from "./encoding";
import type { ICryptoEngine } from "./libsignal-adapter";

export const REPLENISH_COUNT = 50;
export const KYBER_REPLENISH_COUNT = 20;
/** Yield to the JS event loop after this many keys so the UI stays responsive. */
export const PREKEY_YIELD_EVERY = 5;

export class PreKeyManager {
  constructor(
    private readonly crypto: ICryptoEngine,
    private readonly cryptoKeyStore: ICryptoKeyStore,
    private readonly identityStore: IIdentityStore,
    private readonly devicesApi: DevicesApi,
    /** False once the app locked / signed out: a running batch stops at its next yield. */
    private readonly isActive?: () => boolean,
  ) {}

  /**
   * Upload a fresh signed pre-key (new keyId), a batch of EC one-time pre-keys,
   * and (Round 7 PQXDH) a last-resort Kyber-1024 pre-key + batch of one-time Kyber-1024 pre-keys.
   */
  async replenishOneTimePreKeys(): Promise<void> {
    const local = await this.identityStore.getLocalIdentity();
    if (!local) throw new LocalIdentityUnusableError("Local identity missing");

    const identityPrivate = await this.cryptoKeyStore.getIdentityPrivateKey();
    if (!identityPrivate) throw new LocalIdentityUnusableError("Identity private key missing");

    const identityPair = {
      publicKey: local.identityKeyPublic,
      privateKey: identityPrivate,
    };

    const nextSpkId = await this.cryptoKeyStore.getNextSignedPreKeyId();
    const signedPreKey = await this.crypto.generateSignedPreKey(
      identityPair,
      nextSpkId,
    );
    await this.cryptoKeyStore.saveSignedPreKey(signedPreKey);

    const startId = await this.cryptoKeyStore.getNextOtkKeyId();
    const oneTimePreKeys = await this.crypto.generatePreKeys(
      startId,
      REPLENISH_COUNT,
      { yieldEvery: PREKEY_YIELD_EVERY, shouldContinue: this.isActive },
    );
    await this.cryptoKeyStore.saveOneTimePreKeys(oneTimePreKeys);
    await this.cryptoKeyStore.setNextOtkKeyId(startId + REPLENISH_COUNT);

    let lastResortKyberPreKey: KyberPreKeyDto | undefined;
    let oneTimeKyberPreKeys: KyberPreKeyDto[] | undefined;

    if (this.crypto.generateKyberPreKey && this.cryptoKeyStore.saveKyberPreKeys && this.cryptoKeyStore.getNextKyberPreKeyId && this.cryptoKeyStore.setNextKyberPreKeyId) {
      let nextKyberId = await this.cryptoKeyStore.getNextKyberPreKeyId();
      const lr = await this.crypto.generateKyberPreKey(identityPair, nextKyberId++);
      const storedKyber: StoredKyberPreKey[] = [
        {
          keyId: lr.keyId,
          isLastResort: true,
          record: lr.record,
          publicKey: lr.publicKey,
          signature: lr.signature,
        },
      ];
      lastResortKyberPreKey = {
        keyId: lr.keyId,
        publicKeyBase64: bytesToBase64(lr.publicKey),
        signatureBase64: bytesToBase64(lr.signature),
      };

      oneTimeKyberPreKeys = [];
      for (let i = 0; i < KYBER_REPLENISH_COUNT; i++) {
        const otk = await this.crypto.generateKyberPreKey(identityPair, nextKyberId++);
        storedKyber.push({
          keyId: otk.keyId,
          isLastResort: false,
          record: otk.record,
          publicKey: otk.publicKey,
          signature: otk.signature,
        });
        oneTimeKyberPreKeys.push({
          keyId: otk.keyId,
          publicKeyBase64: bytesToBase64(otk.publicKey),
          signatureBase64: bytesToBase64(otk.signature),
        });
      }
      await this.cryptoKeyStore.saveKyberPreKeys(storedKyber);
      await this.cryptoKeyStore.setNextKyberPreKeyId(nextKyberId);
    }

    const body: UploadPreKeysRequest = {
      signedPreKey: {
        keyId: signedPreKey.keyId,
        publicKeyBase64: bytesToBase64(signedPreKey.publicKey),
        signatureBase64: bytesToBase64(signedPreKey.signature),
      },
      oneTimePreKeys: oneTimePreKeys.map((k) => ({
        keyId: k.keyId,
        publicKeyBase64: bytesToBase64(k.publicKey),
      })),
      ...(lastResortKyberPreKey ? { lastResortKyberPreKey } : {}),
      ...(oneTimeKyberPreKeys ? { oneTimeKyberPreKeys } : {}),
    };

    await this.devicesApi.uploadPreKeys(local.deviceId, body);
  }
}
