/**
 * Phase 1 step 10 — identity-key rotation, wired end to end:
 *
 *   1. new libsignal identity key pair + signed prekey + one-time prekeys (same registration id);
 *   2. the MIK (recovery code) re-keys this device in the signed list: same DSK, new identity key,
 *      fresh MIK certificate — submitted together with the new bundle (the server swaps the
 *      device's identity key and replaces its prekeys);
 *   3. every stored Signal session and sender-key secret is re-sealed under the new key and the
 *      new key + prekeys are saved, in one DB transaction (rotateIdentityKeyAndRecords);
 *   4. every 1:1 session is then dropped (sessionStore): contacts' devices bind each of our
 *      devices to the identity key in the signed list, so a ratchet that was started under the
 *      old key is refused on their side. Our next message to each device starts a new session
 *      (prekey message under the new key); a contact's old-session message to us fails once and
 *      triggers the existing session-reset path;
 *   5. our own group sender keys are rotated (afterRotation) so group traffic moves to fresh keys.
 *
 * Contacts see a blocking "device key rotated by owner" alert and resume after accepting.
 */
import type { AccountsApi } from "@/lib/api/accounts-api";
import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import type { ICryptoKeyStore, StoredKyberPreKey } from "@/lib/db/crypto-key-store";
import type { IIdentityStore } from "@/lib/db/identity-store";
import type { ISessionStore } from "@/lib/db/session-store";

import { DEFAULT_OTK_COUNT, type SignalKeyGenerator } from "./account-setup";
import { bytesEqual } from "./bytes";
import { decodeSignedDeviceList } from "./codec";
import { deriveDeviceListState, mikRekeyDevice } from "./device-list";
import type { IDeviceListStore } from "./device-list-store";
import { withMik } from "./mik";
import type { OwnIdentity } from "./own-identity-store";
import { rotateIdentityKeyAndRecords, type SealedRecordRepo } from "./record-protection";
import { validateTransition } from "./transition";

export class IdentityRotationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IdentityRotationError";
  }
}

export async function rotateDeviceIdentityKey(d: {
  own: OwnIdentity;
  recovery: { entropy: Uint8Array; passphrase?: string };
  engine: SignalKeyGenerator;
  accountsApi: Pick<AccountsApi, "getDeviceLists" | "submitDeviceList">;
  cryptoKeyStore: ICryptoKeyStore & { forgetCachedIdentityKey?: () => void };
  identityStore: IIdentityStore;
  recordRepo: SealedRecordRepo;
  /** The session store the app uses (sealed wrapper is fine): every session is dropped after the swap. */
  sessionStore: Pick<ISessionStore, "delete">;
  deviceListStore?: Pick<IDeviceListStore, "save">;
  otkCount?: number;
  now?: () => number;
  afterRotation?: () => Promise<void>;
}): Promise<{ version: number; sessions: number; senderKeys: number }> {
  const now = d.now ?? Date.now;
  const local = await d.identityStore.getLocalIdentity();
  if (!local || local.deviceId !== d.own.deviceId) throw new IdentityRotationError("No account on this phone.");
  const dtos = await d.accountsApi.getDeviceLists(d.own.userId, 1);
  const chain = dtos.map((x) => decodeSignedDeviceList(base64ToBytes(x.signedDeviceListBase64)));
  const state = deriveDeviceListState(chain, { now, pinnedMik: d.own.mikPublic });
  if (!state.ok) throw new IdentityRotationError(`Your device list does not verify (${state.code}).`);
  if (!state.active.some((x) => x.deviceId === d.own.deviceId)) throw new IdentityRotationError("Only an active device can rotate its key.");
  const prev = chain[chain.length - 1]!;

  const identity = await d.engine.generateIdentityKeyPair();
  const spkId = await d.cryptoKeyStore.getNextSignedPreKeyId();
  const signedPreKey = await d.engine.generateSignedPreKey(identity, spkId);
  const otkStart = await d.cryptoKeyStore.getNextOtkKeyId();
  const oneTimePreKeys = await d.engine.generatePreKeys(otkStart, d.otkCount ?? DEFAULT_OTK_COUNT);
  const kyberPreKeys: StoredKyberPreKey[] = [];
  let kyberStart = 1;
  if (typeof d.engine.generateKyberPreKey === "function") {
    kyberStart = (await d.cryptoKeyStore.getNextKyberPreKeyId?.()) ?? 1;
    kyberPreKeys.push(await d.engine.generateKyberPreKey(identity, kyberStart, true));
    for (let i = 0; i < 10; i++) {
      kyberPreKeys.push(await d.engine.generateKyberPreKey(identity, kyberStart + 1 + i, false));
    }
  }

  const issuedAt = Math.max(now(), prev.list.issuedAt + 1);
  const next = await withMik(d.recovery.entropy, d.recovery.passphrase ?? "", (mik) => {
    if (!bytesEqual(mik.publicKey, d.own.mikPublic)) throw new IdentityRotationError("This recovery code does not belong to this account.");
    return mikRekeyDevice({ mik, prev, deviceId: d.own.deviceId, identityKey: identity.publicKey, issuedAt });
  });
  const check = validateTransition(prev, next.signed);
  if (!check.ok) throw new IdentityRotationError(`rotation list rejected locally (${check.code})`);

  const res = await d.accountsApi.submitDeviceList(d.own.userId, {
    signedDeviceListBase64: bytesToBase64(next.wire),
    addedDevices: [
      {
        deviceId: d.own.deviceId,
        registrationId: local.registrationId,
        signedPreKey: { keyId: signedPreKey.keyId, publicKeyBase64: bytesToBase64(signedPreKey.publicKey), signatureBase64: bytesToBase64(signedPreKey.signature) },
        oneTimePreKeys: oneTimePreKeys.map((k) => ({ keyId: k.keyId, publicKeyBase64: bytesToBase64(k.publicKey) })),
        ...(kyberPreKeys.length > 0
          ? {
              kyberPreKeys: kyberPreKeys.map((k) => ({
                keyId: k.keyId,
                publicKeyBase64: bytesToBase64(k.publicKey),
                signatureBase64: bytesToBase64(k.signature),
                isLastResort: k.isLastResort,
              })),
            }
          : {}),
      },
    ],
  });

  const counts = await rotateIdentityKeyAndRecords({
    repo: d.recordRepo,
    cryptoKeyStore: d.cryptoKeyStore,
    newIdentityPrivateKey: identity.privateKey,
    alsoInTransaction: async () => {
      await d.cryptoKeyStore.saveSignedPreKey(signedPreKey);
      await d.cryptoKeyStore.saveOneTimePreKeys(oneTimePreKeys);
      await d.cryptoKeyStore.setNextOtkKeyId(otkStart + oneTimePreKeys.length);
      if (kyberPreKeys.length > 0) {
        await d.cryptoKeyStore.saveKyberPreKeys?.(kyberPreKeys);
        await d.cryptoKeyStore.setNextKyberPreKeyId?.(kyberStart + kyberPreKeys.length);
      }
      await d.identityStore.saveLocalIdentity({ ...local, identityKeyPublic: identity.publicKey });
    },
  });
  await d.deviceListStore?.save(d.own.userId, next.signed, now());
  for (const r of await d.recordRepo.sessions()) {
    await d.sessionStore.delete(r.peerDeviceId).catch(() => undefined);
  }
  d.engine.clearCache?.();
  if (d.afterRotation) {
    try {
      await d.afterRotation();
    } catch {
      // Group keys rotate lazily on the next send if this failed.
    }
  }
  return { version: res.version, ...counts };
}
