/**
 * New-account setup on a phone (Phase 1 plan step 7) — the one code path used by the app's
 * registration screen AND by the server-E2E harness, so the tests exercise the real thing.
 *
 *   recovery entropy (+ optional passphrase) → MIK (in memory only, destroyed at the end)
 *   USK (random, MIK-certified; private key kept wrapped by the device-bound hardware key)
 *   DSK (P-256 in Secure Enclave / StrongBox / TEE, software fallback flagged elsewhere)
 *   libsignal identity + signed prekey + one-time prekeys
 *   device list v1 (MIK-signed, this phone ACTIVE) → POST /accounts
 *
 * No password exists anywhere. Login afterwards is the challenge-response login (DSK + identity key).
 */
import type { AccountsApi, CreateAccountResult, DeviceBundlePayload } from "@/lib/api/accounts-api";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import {
  DEFAULT_KYBER_PREKEY_COUNT,
  generateRegistrationKeysIndividually,
  throwIfRegistrationCanceled,
  wipeRegistrationKeyBundle,
} from "@/lib/crypto/registration-key-bundle";
import { randomUUID } from "@/lib/crypto/random-id";
import type { IdentityKeyPair, PreKey, RegistrationKeyBundle, SignedPreKey } from "@/lib/crypto/types";
import { saveInitialPreKeys, type ICryptoKeyStore, type StoredKyberPreKey } from "@/lib/db/crypto-key-store";
import type { IIdentityStore } from "@/lib/db/identity-store";

import { utf8, zeroize } from "./bytes";
import { genesisDeviceList, sealDeviceName, type DeviceKeys } from "./device-list";
import type { IDeviceListStore } from "./device-list-store";
import { DSK_ALIAS, IDENTITY_WRAP_ALIAS, type CreatedSigningKey, type HardwareKeys } from "./hardware-keys";
import { withMik } from "./mik";
import type { IOwnIdentityStore, OwnIdentity } from "./own-identity-store";
import type { SignedDeviceList } from "./types";
import { certifyUsk, generateUsk } from "./usk";

export const USK_PRIVATE_AAD = utf8("gdot/usk-priv/v1");
export const DEFAULT_OTK_COUNT = 50;

/** The libsignal key generation the setup needs (LibSignalAdapter implements it). */
export type SignalKeyGenerator = {
  generateIdentityKeyPair(): Promise<IdentityKeyPair>;
  generateRegistrationId(): Promise<number>;
  generateSignedPreKey(identity: IdentityKeyPair, keyId: number): Promise<SignedPreKey>;
  generatePreKeys(startId: number, count: number): Promise<PreKey[]>;
  generateKyberPreKey?(identity: IdentityKeyPair, keyId: number, isLastResort: boolean): Promise<StoredKyberPreKey>;
  generateRegistrationKeyBundle?(oneTimeCount: number, signal?: AbortSignal): Promise<RegistrationKeyBundle>;
  clearCache?(): void;
};

export type PreparedDevice = {
  deviceId: string;
  registrationId: number;
  identity: IdentityKeyPair;
  signedPreKey: SignedPreKey;
  oneTimePreKeys: PreKey[];
  kyberPreKeys: StoredKyberPreKey[];
  dsk: CreatedSigningKey;
  dskAlias: string;
  keys: DeviceKeys;
  bundle: DeviceBundlePayload;
};

export type DeviceSigningKey = { dsk: CreatedSigningKey; dskAlias: string };

/** Generate the in-memory Signal keys. Needs neither the PIN nor the local database. */
export async function generateDeviceSignalKeys(
  engine: SignalKeyGenerator,
  otkCount: number = DEFAULT_OTK_COUNT,
  signal?: AbortSignal,
): Promise<RegistrationKeyBundle> {
  throwIfRegistrationCanceled(signal);
  const bundle =
    typeof engine.generateRegistrationKeyBundle === "function"
      ? await engine.generateRegistrationKeyBundle(otkCount, signal)
      : await generateRegistrationKeysIndividually(engine, otkCount, DEFAULT_KYBER_PREKEY_COUNT, signal);
  if (signal?.aborted) {
    wipeRegistrationKeyBundle(bundle);
    throwIfRegistrationCanceled(signal);
  }
  return bundle;
}

/**
 * Create the hardware signing key. With deferExisting, an existing key is left untouched and null
 * is returned: early parallel setup must not erase a key before the DB confirms no account exists.
 */
export async function prepareDeviceSigningKey(
  hardwareKeys: HardwareKeys,
  dskAlias: string = DSK_ALIAS,
  opts?: { deferExisting?: boolean; signal?: AbortSignal },
): Promise<DeviceSigningKey | null> {
  throwIfRegistrationCanceled(opts?.signal);
  if (await hardwareKeys.ownerOf(dskAlias)) {
    if (opts?.deferExisting) return null;
    throwIfRegistrationCanceled(opts?.signal);
    await hardwareKeys.deleteKey(dskAlias);
  }
  throwIfRegistrationCanceled(opts?.signal);
  const dsk = await hardwareKeys.createSigningKey(dskAlias);
  return { dsk, dskAlias };
}

/** Wipe device private keys and, when requested, delete the hardware key of an abandoned setup. */
export async function discardPreparedDevice(
  device: Partial<RegistrationKeyBundle> | null | undefined,
  hardware?: { hardwareKeys: HardwareKeys; dskAlias: string },
): Promise<void> {
  wipeRegistrationKeyBundle(device);
  if (hardware) await hardware.hardwareKeys.deleteKey(hardware.dskAlias).catch(() => undefined);
}

/**
 * Fresh device keys for this phone. A DSK left behind by an aborted earlier attempt is replaced —
 * callers only prepare a device when this phone holds no signed-in account.
 */
export async function prepareDevice(opts: {
  engine: SignalKeyGenerator;
  hardwareKeys: HardwareKeys;
  otkCount?: number;
  dskAlias?: string;
  signal?: AbortSignal;
}): Promise<PreparedDevice> {
  const dskAlias = opts.dskAlias ?? DSK_ALIAS;
  let failed = false;
  const ctrl = new AbortController();
  const stop = () => {
    failed = true;
    ctrl.abort();
  };
  if (opts.signal?.aborted) stop();
  else opts.signal?.addEventListener("abort", stop, { once: true });

  const signing = prepareDeviceSigningKey(opts.hardwareKeys, dskAlias, { signal: ctrl.signal });
  const signalKeys = generateDeviceSignalKeys(opts.engine, opts.otkCount ?? DEFAULT_OTK_COUNT, ctrl.signal);
  // Record the first failure before aborting the sibling branch.
  let firstError: { error: unknown } | undefined;
  const fail = (error: unknown) => {
    if (!firstError) firstError = { error };
    stop();
  };
  try {
    const [s, k] = await Promise.all([
      signing.catch((e: unknown) => { fail(e); return null; }),
      signalKeys.catch((e: unknown) => { fail(e); return null; }),
    ]);
    if (firstError || failed || !s || !k) {
      wipeRegistrationKeyBundle(k);
      if (s) await opts.hardwareKeys.deleteKey(s.dskAlias).catch(() => undefined);
      if (firstError) throw firstError.error;
      throwIfRegistrationCanceled(ctrl.signal);
      throw new Error("Device key generation failed");
    }
    try {
      return assemblePreparedDevice(k, s);
    } catch (e) {
      await discardPreparedDevice(k, { hardwareKeys: opts.hardwareKeys, dskAlias });
      throw e;
    }
  } finally {
    opts.signal?.removeEventListener("abort", stop);
  }
}

export function assemblePreparedDevice(bundle: RegistrationKeyBundle, signing: DeviceSigningKey): PreparedDevice {
  const { identity, registrationId, signedPreKey, oneTimePreKeys, kyberPreKeys } = bundle;
  const { dsk, dskAlias } = signing;
  const deviceId = randomUUID();
  return {
    deviceId,
    registrationId,
    identity,
    signedPreKey,
    oneTimePreKeys,
    kyberPreKeys,
    dsk,
    dskAlias,
    keys: { deviceId, identityKey: identity.publicKey, dskPublic: dsk.publicKey, hwLevel: dsk.level },
    bundle: {
      deviceId,
      registrationId,
      signedPreKey: {
        keyId: signedPreKey.keyId,
        publicKeyBase64: bytesToBase64(signedPreKey.publicKey),
        signatureBase64: bytesToBase64(signedPreKey.signature),
      },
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
  };
}

export type CreatedAccount = {
  result: CreateAccountResult;
  accountId: string;
  /** Device list v1 as submitted (and accepted). */
  list: SignedDeviceList;
  mikPublic: Uint8Array;
  uskPublic: Uint8Array;
  /** USK seed — the caller wraps it with hardware and then zeroises it. */
  uskSeed: Uint8Array;
};

/** Build + MIK-sign device list v1 and create the account. The MIK never leaves this function. */
export async function createMikAccount(opts: {
  username: string;
  recoveryEntropy: Uint8Array;
  passphrase?: string;
  deviceName: string;
  device: PreparedDevice;
  accountsApi: Pick<AccountsApi, "createAccount">;
  now?: () => number;
}): Promise<CreatedAccount> {
  const now = opts.now ?? Date.now;
  const accountId = randomUUID();
  const usk = generateUsk();
  try {
    return await withMik(opts.recoveryEntropy, opts.passphrase ?? "", async (mik) => {
      const v1 = genesisDeviceList({
        mik,
        account: { accountId, mikPublic: mik.publicKey, uskPublic: usk.publicKey, uskCertSig: certifyUsk(mik, accountId, usk.publicKey) },
        device: opts.device.keys,
        encName: sealDeviceName(usk.seed, opts.device.deviceId, opts.deviceName),
        issuedAt: now(),
      });
      const result = await opts.accountsApi.createAccount({
        username: opts.username,
        signedDeviceListBase64: bytesToBase64(v1.wire),
        device: opts.device.bundle,
      });
      return { result, accountId, list: v1.signed, mikPublic: mik.publicKey, uskPublic: usk.publicKey, uskSeed: usk.seed };
    });
  } catch (e) {
    zeroize(usk.seed);
    throw e;
  }
}

/** Save a prepared device's prekeys and next-id counters in one batch. */
export function persistDevicePreKeys(store: ICryptoKeyStore, device: PreparedDevice): Promise<void> {
  const kyberPreKeys = device.kyberPreKeys ?? [];
  return saveInitialPreKeys(store, {
    signedPreKey: device.signedPreKey,
    oneTimePreKeys: device.oneTimePreKeys,
    nextOtkKeyId: device.oneTimePreKeys[device.oneTimePreKeys.length - 1]!.keyId + 1,
    kyberPreKeys,
    nextKyberPreKeyId: kyberPreKeys.length > 0 ? kyberPreKeys[kyberPreKeys.length - 1]!.keyId + 1 : undefined,
  });
}

/** Save everything the phone needs after the server accepted the account. */
export async function persistNewAccount(opts: {
  username: string;
  device: PreparedDevice;
  account: CreatedAccount;
  hardwareKeys: HardwareKeys;
  identityStore: IIdentityStore;
  cryptoKeyStore: ICryptoKeyStore;
  ownIdentityStore: IOwnIdentityStore;
  deviceListStore: IDeviceListStore;
  now?: () => number;
}): Promise<OwnIdentity> {
  const now = opts.now ?? Date.now;
  const { device, account } = opts;
  const userId = account.result.userId;
  // GC-17: the row first — the private key is a column of it, and saving it throws without one.
  await opts.identityStore.saveLocalIdentity({
    userId,
    deviceId: account.result.deviceId,
    username: opts.username,
    registrationId: device.registrationId,
    identityKeyPublic: device.identity.publicKey,
  });
  await opts.cryptoKeyStore.saveIdentityPrivateKey(device.identity.privateKey);
  await persistDevicePreKeys(opts.cryptoKeyStore, device);
  let uskPrivateWrapped: Uint8Array;
  try {
    uskPrivateWrapped = await opts.hardwareKeys.wrap(IDENTITY_WRAP_ALIAS, account.uskSeed, USK_PRIVATE_AAD);
  } finally {
    zeroize(account.uskSeed);
  }
  const own: OwnIdentity = {
    userId,
    deviceId: account.result.deviceId,
    accountId: account.accountId,
    mikPublic: account.mikPublic,
    uskPublic: account.uskPublic,
    uskPrivateWrapped,
    dskAlias: device.dskAlias,
    dskPublic: device.dsk.publicKey,
    hwLevel: device.dsk.level,
    createdAt: now(),
  };
  await opts.ownIdentityStore.save(own);
  await opts.deviceListStore.save(userId, account.list, now());
  return own;
}

/** Unwrap the USK seed (hardware) — callers zeroise it after use. */
export function revealUskSeed(hardwareKeys: HardwareKeys, own: OwnIdentity): Promise<Uint8Array> {
  return hardwareKeys.unwrap(IDENTITY_WRAP_ALIAS, own.uskPrivateWrapped, USK_PRIVATE_AAD);
}
