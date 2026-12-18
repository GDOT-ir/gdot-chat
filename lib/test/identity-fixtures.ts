/**
 * Test fixtures for the Phase 1 identity flow (plan step 7). Every call makes a FRESH recovery
 * code → fresh MIK, so tests never share accounts. Registration goes through the production code
 * (prepareDevice → createMikAccount → persistNewAccount → challengeLogin); linking a second phone
 * is the MIK instant add ("set this phone up with the recovery code") until QR linking (step 8).
 */
import type { AccountsApi } from "@/lib/api/accounts-api";
import type { AuthResult } from "@/lib/api/api-types";
import type { AuthApi } from "@/lib/api/auth-api";
import { challengeLogin } from "@/lib/auth/challenge-login";
import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import type { ICryptoKeyStore } from "@/lib/db/crypto-key-store";
import type { IIdentityStore } from "@/lib/db/identity-store";
import {
  USK_PRIVATE_AAD,
  createMikAccount,
  persistNewAccount,
  prepareDevice,
  revealUskSeed,
  type SignalKeyGenerator,
} from "@/lib/identity/account-setup";
import { zeroize } from "@/lib/identity/bytes";
import { decodeSignedDeviceList } from "@/lib/identity/codec";
import { deriveDeviceListState, mikAddDevice, sealDeviceName } from "@/lib/identity/device-list";
import type { IDeviceListStore } from "@/lib/identity/device-list-store";
import { IDENTITY_WRAP_ALIAS, type HardwareKeys } from "@/lib/identity/hardware-keys";
import { withMik } from "@/lib/identity/mik";
import type { IOwnIdentityStore, OwnIdentity } from "@/lib/identity/own-identity-store";
import { generateRecoveryEntropy } from "@/lib/identity/recovery-code";
import type { SignedDeviceList } from "@/lib/identity/types";

export const TEST_LOGIN_ORIGIN = "gdot-chat";

/** A fresh 24-word recovery code (as entropy) — never reused between tests. */
export function freshRecoveryEntropy(): Uint8Array {
  return generateRecoveryEntropy();
}

export type PhoneIdentityDeps = {
  engine: SignalKeyGenerator;
  hardwareKeys: HardwareKeys;
  identityStore: IIdentityStore;
  cryptoKeyStore: ICryptoKeyStore;
  ownIdentityStore: IOwnIdentityStore;
  deviceListStore: IDeviceListStore;
  authApi: Pick<AuthApi, "createChallenge" | "verifyChallenge">;
  accountsApi: Pick<AccountsApi, "createAccount" | "submitDeviceList" | "getDeviceLists">;
  otkCount?: number;
  loginOrigin?: string;
};

export type RegisteredIdentity = {
  auth: AuthResult;
  username: string;
  /** The account's recovery code (test-only: lets fixtures act with the MIK later). */
  recoveryEntropy: Uint8Array;
  own: OwnIdentity;
};

/** Register a brand-new MIK account on this phone and log in (exactly what the app does). */
export async function registerTestIdentity(
  deps: PhoneIdentityDeps,
  opts: { username: string; deviceName?: string; recoveryEntropy?: Uint8Array },
): Promise<RegisteredIdentity> {
  const recoveryEntropy = opts.recoveryEntropy ?? freshRecoveryEntropy();
  const username = opts.username.trim().toLowerCase();
  const device = await prepareDevice({ engine: deps.engine, hardwareKeys: deps.hardwareKeys, otkCount: deps.otkCount ?? 30 });
  const account = await createMikAccount({
    username,
    recoveryEntropy,
    deviceName: opts.deviceName ?? "e2e-phone",
    device,
    accountsApi: deps.accountsApi,
  });
  const own = await persistNewAccount({ username, device, account, ...deps });
  const auth = await challengeLogin(deps.authApi, {
    deviceId: own.deviceId,
    identityPrivateKey: () => deps.cryptoKeyStore.getIdentityPrivateKey(),
    hardwareKeys: deps.hardwareKeys,
    dskAlias: own.dskAlias,
    expectedOrigin: deps.loginOrigin ?? TEST_LOGIN_ORIGIN,
  });
  return { auth, username, recoveryEntropy, own };
}

/** The account's verified chain from the server (v1 → latest). */
export async function fetchVerifiedChain(
  accountsApi: Pick<AccountsApi, "getDeviceLists">,
  userId: string,
  pinnedMik?: Uint8Array,
): Promise<SignedDeviceList[]> {
  const dtos = await accountsApi.getDeviceLists(userId, 1);
  const chain = dtos.map((d) => decodeSignedDeviceList(base64ToBytes(d.signedDeviceListBase64)));
  const state = deriveDeviceListState(chain, { now: Date.now, pinnedMik });
  if (!state.ok) throw new Error(`device list chain does not verify: ${state.code} ${state.detail}`);
  return chain;
}

/**
 * Add a second phone to an existing account with the MIK (instant ACTIVE add) and log it in.
 * `from` supplies the recovery code and the USK (unwrapped from `from`'s hardware and re-wrapped
 * on the new phone's hardware — what QR linking will carry over an encrypted channel in step 8).
 */
export async function linkTestIdentity(
  deps: PhoneIdentityDeps,
  from: {
    recoveryEntropy: Uint8Array;
    own: OwnIdentity;
    hardwareKeys: HardwareKeys;
    username: string;
    /** The existing (signed-in) phone's API: reading the device-list chain needs an authenticated caller. */
    accountsApi: Pick<AccountsApi, "getDeviceLists">;
  },
  opts?: { deviceName?: string },
): Promise<RegisteredIdentity> {
  const userId = from.own.userId;
  const chain = await fetchVerifiedChain(from.accountsApi, userId, from.own.mikPublic);
  const prev = chain[chain.length - 1]!;
  const device = await prepareDevice({ engine: deps.engine, hardwareKeys: deps.hardwareKeys, otkCount: deps.otkCount ?? 30 });
  const uskSeed = await revealUskSeed(from.hardwareKeys, from.own);
  let uskPrivateWrapped: Uint8Array;
  let next: ReturnType<typeof mikAddDevice>;
  try {
    next = await withMik(from.recoveryEntropy, "", (mik) =>
      mikAddDevice({
        mik,
        prev,
        device: device.keys,
        encName: sealDeviceName(uskSeed, device.deviceId, opts?.deviceName ?? "e2e-linked"),
        issuedAt: Date.now(),
      }),
    );
    uskPrivateWrapped = await deps.hardwareKeys.wrap(IDENTITY_WRAP_ALIAS, uskSeed, USK_PRIVATE_AAD);
  } finally {
    zeroize(uskSeed);
  }
  await deps.accountsApi.submitDeviceList(userId, {
    signedDeviceListBase64: bytesToBase64(next.wire),
    addedDevices: [device.bundle],
  });
  // Same order as the app (GC-17): the local_identity row before the key stored in it.
  await deps.identityStore.saveLocalIdentity({
    userId,
    deviceId: device.deviceId,
    username: from.username,
    registrationId: device.registrationId,
    identityKeyPublic: device.identity.publicKey,
  });
  await deps.cryptoKeyStore.saveIdentityPrivateKey(device.identity.privateKey);
  await deps.cryptoKeyStore.saveSignedPreKey(device.signedPreKey);
  await deps.cryptoKeyStore.saveOneTimePreKeys(device.oneTimePreKeys);
  await deps.cryptoKeyStore.setNextOtkKeyId(device.oneTimePreKeys[device.oneTimePreKeys.length - 1]!.keyId + 1);
  if (device.kyberPreKeys && device.kyberPreKeys.length > 0) {
    await deps.cryptoKeyStore.saveKyberPreKeys?.(device.kyberPreKeys);
    await deps.cryptoKeyStore.setNextKyberPreKeyId?.(device.kyberPreKeys[device.kyberPreKeys.length - 1]!.keyId + 1);
  }
  const own: OwnIdentity = {
    userId,
    deviceId: device.deviceId,
    accountId: prev.list.accountId,
    mikPublic: prev.list.mikPublic,
    uskPublic: prev.list.uskPublic,
    uskPrivateWrapped,
    dskAlias: device.dskAlias,
    dskPublic: device.dsk.publicKey,
    hwLevel: device.dsk.level,
    createdAt: Date.now(),
  };
  await deps.ownIdentityStore.save(own);
  for (const s of [...chain, next.signed]) await deps.deviceListStore.save(userId, s, Date.now());
  const auth = await challengeLogin(deps.authApi, {
    deviceId: device.deviceId,
    identityPrivateKey: () => deps.cryptoKeyStore.getIdentityPrivateKey(),
    hardwareKeys: deps.hardwareKeys,
    dskAlias: device.dskAlias,
    expectedOrigin: deps.loginOrigin ?? TEST_LOGIN_ORIGIN,
  });
  return { auth, username: from.username, recoveryEntropy: from.recoveryEntropy, own };
}
