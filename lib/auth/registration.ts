import type { AccountsApi } from "@/lib/api/accounts-api";
import type { Reauthenticator } from "@/lib/api/api-client";
import type { AuthResult } from "@/lib/api/api-types";
import type { AuthApi } from "@/lib/api/auth-api";
import { AppAuthError } from "@/lib/auth/app-auth-error";
import { challengeLogin, type ChallengeSigner } from "@/lib/auth/challenge-login";
import { createRegistrationProgress, type RegistrationStageListener } from "@/lib/auth/registration-progress";
import { createRegistrationSetupSession } from "@/lib/auth/parallel-registration-setup";
import { markFreshRegistrationPreKeys } from "@/lib/crypto/fresh-registration-prekeys";
import { appLockStore } from "@/lib/session/app-lock-store";
import { zeroize } from "@/lib/identity/bytes";
import type { ICryptoKeyStore } from "@/lib/db/crypto-key-store";
import { clearLegacyAsyncStorage } from "@/lib/db/clear-legacy-storage";
import type { IDatabase } from "@/lib/db/database-types";
import type { IIdentityStore } from "@/lib/db/identity-store";
import type { IKekManager } from "@/lib/db/kek-manager";
import {
  createMikAccount,
  persistNewAccount,
  prepareDevice,
  type PreparedDevice,
  type SignalKeyGenerator,
} from "@/lib/identity/account-setup";
import { recoverMikAccount } from "@/lib/identity/account-recovery";
import type { IDeviceListStore } from "@/lib/identity/device-list-store";
import type { HardwareKeys } from "@/lib/identity/hardware-keys";
import type { IOwnIdentityStore } from "@/lib/identity/own-identity-store";
import type { AuthStore } from "@/lib/session/auth-store";

/**
 * Make sure this phone has a DB KEK. Round 5: the app PIN is required for everyone; the
 * fingerprint shortcut is optional on top (`biometric: true`, only with a Strong biometric).
 */
export async function ensureKek(
  kekManager: IKekManager,
  appPin?: string,
  opts?: { biometric?: boolean },
): Promise<void> {
  if (await kekManager.hasKek()) return;
  if (!appPin) throw new AppAuthError("PIN_REQUIRED");
  await kekManager.createKek(appPin, { biometric: opts?.biometric ?? false });
}

/** Why a registration / sign-in on this phone could not go ahead (beyond KEK / biometric errors). */
export type AccountFlowErrorCode =
  /** Register: this phone already holds a signed-in account's data. */
  | "PHONE_HAS_ACCOUNT"
  /** Sign in on this phone: there is no account on this phone (link or recover instead). */
  | "NO_LOCAL_ACCOUNT"
  /** Sign in on this phone: the server no longer accepts this device (revoked / removed). */
  | "DEVICE_NOT_ACCEPTED";

const ACCOUNT_FLOW_MESSAGES: Record<AccountFlowErrorCode, string> = {
  PHONE_HAS_ACCOUNT:
    "This phone already has an account. Sign in on this phone, or log out first — logging out erases it from this phone.",
  NO_LOCAL_ACCOUNT:
    "There is no account on this phone yet. Create one, link this phone from your other phone, or recover with your recovery code.",
  DEVICE_NOT_ACCEPTED:
    "Your account no longer accepts this phone (it was removed from your devices). Link it again from your other phone or recover with your recovery code.",
};

export class AccountFlowError extends Error {
  constructor(readonly code: AccountFlowErrorCode) {
    super(ACCOUNT_FLOW_MESSAGES[code]);
    this.name = "AccountFlowError";
  }
}

/** Unlock the local DB (and KEK-sealed AuthStore) with the existing KEK or a new one. */
async function openLocalDb(
  p: { kekManager: IKekManager; db: IDatabase; authStore?: Partial<Pick<AuthStore, "unlock" | "unlockWithNativeVault">>; appPin?: string | Uint8Array },
  hadKek: boolean,
) {
  if (typeof p.kekManager.getDbUnlockCredential === "function") {
    const cred = await p.kekManager.getDbUnlockCredential({ pin: p.appPin });
    if (cred.kind === "vault") {
      if (typeof p.db.openWithNativeVault !== "function") {
        throw new Error("Native key-vault SQLCipher bridge is unavailable in this build");
      }
      if (!hadKek) await p.db.deleteDatabase();
      if (!p.db.isOpen()) await p.db.openWithNativeVault(cred.handle);
      if (typeof p.authStore?.unlockWithNativeVault === "function") {
        await p.authStore.unlockWithNativeVault(cred.handle);
      }
    } else {
      try {
        if (!hadKek) await p.db.deleteDatabase();
        if (!p.db.isOpen()) await p.db.open(cred.bytes);
        await p.authStore?.unlock?.(cred.bytes);
      } finally {
        cred.bytes.fill(0);
      }
    }
  } else if (typeof p.kekManager.getKeyBytesForDb === "function") {
    const keyBytes = await p.kekManager.getKeyBytesForDb({ pin: p.appPin });
    try {
      // A new KEK cannot open an orphan SQLCipher file from a previous install.
      if (!hadKek) await p.db.deleteDatabase();
      if (!p.db.isOpen()) await p.db.open(keyBytes);
      await p.authStore?.unlock?.(keyBytes);
    } finally {
      keyBytes.fill(0);
    }
  } else {
    const passphrase = await p.kekManager.getPassphraseForDb({ pin: p.appPin });
    // A new KEK cannot open an orphan SQLCipher file from a previous install.
    if (!hadKek) await p.db.deleteDatabase();
    if (!p.db.isOpen()) await p.db.open(passphrase);
    await p.authStore?.unlock?.(passphrase);
  }
  await clearLegacyAsyncStorage();
}

export type RegisterUserParams = {
  username: string;
  /** 32 bytes behind the 24-word recovery code the user just wrote down. */
  recoveryEntropy: Uint8Array;
  /** Optional recovery passphrase ("25th word"). */
  passphrase?: string;
  deviceName: string;
  authApi: Pick<AuthApi, "createChallenge" | "verifyChallenge">;
  accountsApi: Pick<AccountsApi, "createAccount">;
  crypto: SignalKeyGenerator;
  hardwareKeys: HardwareKeys;
  authStore: Pick<AuthStore, "setTokens"> & Partial<Pick<AuthStore, "unlock" | "unlockWithNativeVault">>;
  kekManager: IKekManager;
  db: IDatabase;
  identityStore: IIdentityStore;
  cryptoKeyStore: ICryptoKeyStore;
  ownIdentityStore: IOwnIdentityStore;
  deviceListStore: IDeviceListStore;
  /** lib/config LOGIN_ORIGIN. */
  loginOrigin: string;
  /** Required (round 5): the app PIN always unwraps the DB KEK. */
  appPin?: string;
  /** Also add the fingerprint shortcut (Strong biometric only; PIN keeps working). */
  enableBiometric?: boolean;
  now?: () => number;
  /** Cancels registration before the account is sent to the server. */
  signal?: AbortSignal;
  /** Optional progress callback for the setup screen. */
  onStage?: RegistrationStageListener;
};

/**
 * Create a new account on this phone (Phase 1 step 7): MIK from the recovery code, USK, hardware
 * DSK, MIK-signed device list v1, then the challenge login. No password.
 *
 * The app lock comes first (required app PIN → KEK, optional fingerprint shortcut), so PIN_REQUIRED never leaves a
 * half-created server account. Leaves the DB open and the KEK cached so /lock enters directly.
 */
export async function registerUser(params: RegisterUserParams): Promise<AuthResult> {
  const progress = createRegistrationProgress(params.onStage);
  progress.stage("securing-pin");
  const hadKek = await params.kekManager.hasKek();
  const username = params.username.trim().toLowerCase();

  // Preserve the original refusal: without a PIN and without a KEK, generate nothing.
  if (!hadKek && !params.appPin) {
    await progress.time("create-kek", () => ensureKek(params.kekManager, params.appPin, { biometric: params.enableBiometric }));
  }

  const setup = createRegistrationSetupSession({
    engine: params.crypto,
    hardwareKeys: params.hardwareKeys,
    signal: params.signal,
    subscribeLock: (cancel) => appLockStore.onLock(cancel),
    time: (step, fn) => progress.time(step, fn),
  });
  let device: PreparedDevice;
  let persisting = false;
  try {
    const openLocal = async () => {
      setup.check();
      await progress.time("create-kek", () => ensureKek(params.kekManager, params.appPin, { biometric: params.enableBiometric }));
      setup.check();
      await progress.time("open-db", () => openLocalDb(params, hadKek));
      setup.check();
      if (await params.identityStore.getLocalIdentity()) throw new AccountFlowError("PHONE_HAS_ACCOUNT");
      progress.stage("creating-keys");
    };
    device = await setup.prepare(openLocal);

    const serverCall = <T>(fn: () => Promise<T>) => {
      setup.beginServer();
      progress.stage("registering-account");
      return progress.time("server-call", fn);
    };
    setup.check();
    const account = await progress.time("create-account", () => createMikAccount({
      username,
      recoveryEntropy: params.recoveryEntropy,
      passphrase: params.passphrase,
      deviceName: params.deviceName,
      device,
      accountsApi: { createAccount: (...args) => serverCall(() => params.accountsApi.createAccount(...args)) },
      now: params.now,
    }));
    progress.stage("registering-account");
    persisting = true;
    try {
      await progress.time("persist-account", () => persistNewAccount({
        username,
        device,
        account,
        hardwareKeys: params.hardwareKeys,
        identityStore: params.identityStore,
        cryptoKeyStore: params.cryptoKeyStore,
        ownIdentityStore: params.ownIdentityStore,
        deviceListStore: params.deviceListStore,
        now: params.now,
      }));
      markFreshRegistrationPreKeys(account.result.deviceId);
      const auth = await progress.time("login", () => challengeLogin(params.authApi, {
        deviceId: account.result.deviceId,
        identityPrivateKey: () => params.cryptoKeyStore.getIdentityPrivateKey(),
        hardwareKeys: params.hardwareKeys,
        dskAlias: device.dskAlias,
        expectedOrigin: params.loginOrigin,
      }));
      await params.authStore.setTokens(auth);
      return auth;
    } catch (e) {
      // The server accepted the account. Keep the hardware key if any local identity was saved.
      let stored = true;
      try {
        stored = Boolean(await params.identityStore.getLocalIdentity());
      } catch {
        // Unknown DB state: do not destroy a hardware key that may still be needed.
      }
      if (!stored) await setup.discard();
      zeroize(account.uskSeed);
      throw e;
    }
  } catch (e) {
    // Persistence and login failures are handled by the inner catch above.
    if (!persisting) await setup.discard();
    throw e;
  } finally {
    setup.finish();
  }
}

export type RecoverOnThisPhoneParams = Omit<RegisterUserParams, "username" | "accountsApi"> & {
  accountsApi: Pick<AccountsApi, "recoveryLookup" | "submitDeviceList">;
};

/**
 * Step 10, recovery on a new phone: app lock first, then ONE MIK-signed list that removes every
 * old device, adds this phone ACTIVE and rotates the USK (account-recovery.ts), then persist and
 * challenge login. The old devices lose their tokens and mailboxes on the server.
 */
export async function recoverOnThisPhone(params: RecoverOnThisPhoneParams): Promise<AuthResult & { username: string; removedDeviceIds: string[] }> {
  const progress = createRegistrationProgress(params.onStage);
  progress.stage("securing-pin");
  const hadKek = await params.kekManager.hasKek();
  await progress.time("create-kek", () => ensureKek(params.kekManager, params.appPin, { biometric: params.enableBiometric }));
  await progress.time("open-db", () => openLocalDb(params, hadKek));
  if (await params.identityStore.getLocalIdentity()) throw new AccountFlowError("PHONE_HAS_ACCOUNT");
  progress.stage("creating-keys");
  const serverCall = <T>(fn: () => Promise<T>) => {
    progress.stage("registering-account");
    return progress.time("server-call", fn);
  };

  const device = await progress.time("prepare-device", () => prepareDevice({ engine: params.crypto, hardwareKeys: params.hardwareKeys }));
  const account = await progress.time("create-account", () => recoverMikAccount({
    recoveryEntropy: params.recoveryEntropy,
    passphrase: params.passphrase,
    deviceName: params.deviceName,
    device,
    accountsApi: {
      recoveryLookup: (...args) => serverCall(() => params.accountsApi.recoveryLookup(...args)),
      submitDeviceList: (...args) => serverCall(() => params.accountsApi.submitDeviceList(...args)),
    },
    now: params.now,
  }));
  progress.stage("registering-account");
  await progress.time("persist-account", () => persistNewAccount({
    username: account.username,
    device,
    account,
    hardwareKeys: params.hardwareKeys,
    identityStore: params.identityStore,
    cryptoKeyStore: params.cryptoKeyStore,
    ownIdentityStore: params.ownIdentityStore,
    deviceListStore: params.deviceListStore,
    now: params.now,
  }));
  const auth = await progress.time("login", () => challengeLogin(params.authApi, {
    deviceId: account.result.deviceId,
    identityPrivateKey: () => params.cryptoKeyStore.getIdentityPrivateKey(),
    hardwareKeys: params.hardwareKeys,
    dskAlias: device.dskAlias,
    expectedOrigin: params.loginOrigin,
  }));
  await params.authStore.setTokens(auth);
  return { ...auth, username: account.username, removedDeviceIds: account.removedDeviceIds };
}

/**
 * Step 8, new phone: the app lock first (required PIN → KEK, optional fingerprint), open the
 * local DB, refuse if an account is already here. Then the QR link can start (device-linking.ts).
 */
export async function prepareLinkOnThisPhone(params: {
  kekManager: IKekManager;
  db: IDatabase;
  identityStore: IIdentityStore;
  authStore?: Partial<Pick<AuthStore, "unlock" | "unlockWithNativeVault">>;
  appPin?: string;
  enableBiometric?: boolean;
}): Promise<void> {
  const hadKek = await params.kekManager.hasKek();
  await ensureKek(params.kekManager, params.appPin, { biometric: params.enableBiometric });
  await openLocalDb(params, hadKek);
  if (await params.identityStore.getLocalIdentity()) throw new AccountFlowError("PHONE_HAS_ACCOUNT");
}

/** The challenge signer for the account already on this phone (null if there is none). */
export async function localChallengeSigner(p: {
  identityStore: IIdentityStore;
  cryptoKeyStore: ICryptoKeyStore;
  ownIdentityStore?: IOwnIdentityStore;
  hardwareKeys: HardwareKeys;
  loginOrigin: string;
}): Promise<ChallengeSigner | null> {
  const local = await p.identityStore.getLocalIdentity();
  if (!local) return null;
  const own = p.ownIdentityStore ? await p.ownIdentityStore.get() : null;
  return {
    deviceId: local.deviceId,
    identityPrivateKey: () => p.cryptoKeyStore.getIdentityPrivateKey(),
    hardwareKeys: p.hardwareKeys,
    dskAlias: own?.dskAlias,
    expectedOrigin: p.loginOrigin,
  };
}

export type SignInOnThisPhoneParams = {
  authApi: Pick<AuthApi, "createChallenge" | "verifyChallenge">;
  hardwareKeys: HardwareKeys;
  authStore: Pick<AuthStore, "setTokens"> & Partial<Pick<AuthStore, "unlock" | "unlockWithNativeVault">>;
  kekManager: IKekManager;
  db: IDatabase;
  identityStore: IIdentityStore;
  cryptoKeyStore: ICryptoKeyStore;
  ownIdentityStore?: IOwnIdentityStore;
  deviceListStore?: Pick<IDeviceListStore, "clear">;
  loginOrigin: string;
  appPin?: string;
};

/**
 * "Sign in on this phone": the account's keys are already here (the session expired or was
 * revoked server-side for this device only). Unlock with the existing app lock (biometric or
 * app PIN), then challenge login. Never creates a KEK: no KEK means no account on this phone.
 */
export async function signInOnThisPhone(params: SignInOnThisPhoneParams): Promise<AuthResult> {
  if (!(await params.kekManager.hasKek())) throw new AccountFlowError("NO_LOCAL_ACCOUNT");
  const mode = await params.kekManager.getLockMode();
  if (mode === "pin" && !params.appPin) throw new AppAuthError("PIN_REQUIRED");
  await openLocalDb(params, true);
  const signer = await localChallengeSigner(params);
  if (!signer) throw new AccountFlowError("NO_LOCAL_ACCOUNT");
  let auth: AuthResult;
  try {
    auth = await challengeLogin(params.authApi, signer);
  } catch (e) {
    const status = (e as { status?: unknown })?.status;
    if (status === 401 || status === 403 || status === 404) {
      // P2-10: best-effort local device-list cache clear when the server no longer accepts this device.
      const own = await params.ownIdentityStore?.get().catch(() => null);
      if (own && params.deviceListStore) {
        await params.deviceListStore.clear(own.userId).catch(() => undefined);
      }
      throw new AccountFlowError("DEVICE_NOT_ACCEPTED");
    }
    throw e;
  }
  await params.authStore.setTokens(auth);
  return auth;
}

/**
 * ApiClient re-login hook: when the refresh token is rejected, sign a new challenge with this
 * phone's keys. Only works while the app is unlocked (DB open); otherwise returns null and the
 * session expires as before.
 */
export function createChallengeReauthenticator(p: {
  db: Pick<IDatabase, "isOpen">;
  identityStore: IIdentityStore;
  cryptoKeyStore: ICryptoKeyStore;
  ownIdentityStore?: IOwnIdentityStore;
  hardwareKeys: HardwareKeys;
  loginOrigin: string;
  /** The app lock state: no silent re-login while the app is locked. */
  isUnlocked?: () => boolean;
}): Reauthenticator {
  return async (transport) => {
    if (!p.db.isOpen()) return null;
    if (p.isUnlocked && !p.isUnlocked()) return null;
    const signer = await localChallengeSigner(p);
    if (!signer) return null;
    return challengeLogin(transport, signer);
  };
}
