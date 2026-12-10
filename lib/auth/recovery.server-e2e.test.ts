/**
 * Round 7 / step 10 end to end against the real API: account recovery on a new phone with the
 * recovery code (+ passphrase), signed self-removal, and the revoked phone noticing it was removed.
 * Real libsignal, real KEK manager, simulated secure hardware; every test makes its own accounts.
 */
import { beforeEach, describe, expect, it } from "vitest";

import * as SecureStore from "expo-secure-store";
import { __resetBiometricStub, __setBiometricStub, SecurityLevel } from "expo-local-authentication";

import { ApiClient, ApiError } from "@/lib/api/api-client";
import { AccountsApi } from "@/lib/api/accounts-api";
import { AuthApi } from "@/lib/api/auth-api";
import { recoverOnThisPhone, registerUser } from "@/lib/auth/registration";
import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import { LibSignalAdapter } from "@/lib/crypto/libsignal-adapter";
import { KekManager } from "@/lib/db/kek-manager";
import { isThisDeviceRemoved, RecoveryError, signSelfRemoval } from "@/lib/identity/account-recovery";
import { deriveDeviceListState } from "@/lib/identity/device-list";
import { HardwareKeys } from "@/lib/identity/hardware-keys";
import { HardwareWrappedCryptoKeyStore, IdentityKeyProtector } from "@/lib/identity/identity-key-protector";
import { generateRecoveryEntropy } from "@/lib/identity/recovery-code";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { MemoryAuthStore } from "@/lib/session/memory-auth-store";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";
import { fetchVerifiedChain, linkTestIdentity, TEST_LOGIN_ORIGIN } from "@/lib/test/identity-fixtures";
import { destructiveSignOut } from "@/lib/session/destructive-sign-out";
import { MemoryPendingRevokeStore } from "@/lib/session/pending-revoke-store";
import { wipeIfRemoved } from "@/lib/session/removed-device-wipe";
import { createMemoryPhone } from "@/lib/test/memory-phone";
import { uniqueUsername } from "@/lib/test/server-e2e/client-stack";

const T = 180_000;
const stub = SecureStore as typeof SecureStore & {
  __resetSecureStoreStub(): void;
  __setCanUseBiometricAuthentication(v: boolean): void;
};

function newPhone() {
  const phone = createMemoryPhone();
  const authStore = new MemoryAuthStore();
  const hardwareKeys = new HardwareKeys({ native: new MemoryNativeKeyBackend("STRONGBOX"), software: new SoftwareKeyBackend(new MemorySecretStorage()) });
  const cryptoKeyStore = new HardwareWrappedCryptoKeyStore(phone.stores.cryptoKeyStore, new IdentityKeyProtector(hardwareKeys));
  const client = new ApiClient(authStore);
  return {
    phone,
    client,
    deps: {
      authApi: new AuthApi(client),
      accountsApi: new AccountsApi(client),
      crypto: new LibSignalAdapter(phone.stores.identityStore, cryptoKeyStore, phone.stores.sessionStore),
      hardwareKeys,
      authStore,
      kekManager: new KekManager(),
      db: phone.db,
      identityStore: phone.stores.identityStore,
      cryptoKeyStore,
      ownIdentityStore: phone.stores.ownIdentityStore,
      deviceListStore: phone.stores.deviceListStore,
      loginOrigin: TEST_LOGIN_ORIGIN,
    },
  };
}
type Phone = ReturnType<typeof newPhone>;

const pin = () => String(10_000_000 + Math.floor(Math.random() * 89_999_999));

async function register(p: Phone, passphrase = "") {
  const username = uniqueUsername("rec");
  const recoveryEntropy = generateRecoveryEntropy();
  const auth = await registerUser({ ...p.deps, username, recoveryEntropy: recoveryEntropy.slice(), passphrase, deviceName: "old phone", appPin: pin() });
  return { auth, username, recoveryEntropy };
}

/** Each phone has its own SecureStore (the stub is process-wide): reset it before the next install. */
function switchPhone() {
  stub.__resetSecureStoreStub();
  stub.__setCanUseBiometricAuthentication(false);
  __setBiometricStub({ enrolled: false, level: SecurityLevel.NONE });
}

async function status(p: Promise<unknown>): Promise<number> {
  try {
    await p;
    return 200;
  } catch (e) {
    if (e instanceof ApiError) return e.status;
    throw e;
  }
}

beforeEach(async () => {
  await ensureSignalInitialized();
  stub.__resetSecureStoreStub();
  __resetBiometricStub();
  switchPhone();
});

describe("account recovery on a new phone (server E2E)", () => {
  it(
    "the code + passphrase replace every old device, rotate the USK, and the old phone is locked out and detects it",
    async () => {
      const oldPhone = newPhone();
      const passphrase = `pass-${Math.random().toString(36).slice(2)}`;
      const reg = await register(oldPhone, passphrase);
      const oldOwn = (await oldPhone.deps.ownIdentityStore.get())!;
      const before = await fetchVerifiedChain(oldPhone.deps.accountsApi, reg.auth.userId, oldOwn.mikPublic);
      expect(await isThisDeviceRemoved({ own: oldOwn, accountsApi: oldPhone.deps.accountsApi, knownLatest: before[before.length - 1]! })).toBe(false);

      switchPhone();
      const newer = newPhone();
      const rec = await recoverOnThisPhone({ ...newer.deps, recoveryEntropy: reg.recoveryEntropy.slice(), passphrase, deviceName: "new phone", appPin: pin() });
      expect(rec.userId).toBe(reg.auth.userId);
      expect(rec.username).toBe(reg.username);
      expect(rec.removedDeviceIds).toEqual([reg.auth.deviceId]);

      const chain = await fetchVerifiedChain(newer.deps.accountsApi, rec.userId, oldOwn.mikPublic);
      const st = deriveDeviceListState(chain, { now: Date.now, pinnedMik: oldOwn.mikPublic });
      expect(st.ok).toBe(true);
      if (!st.ok) return;
      expect(st.active.map((d) => d.deviceId)).toEqual([rec.deviceId]);
      expect(st.list.uskPublic).not.toEqual(before[before.length - 1]!.list.uskPublic);
      const newOwn = (await newer.deps.ownIdentityStore.get())!;
      expect(newOwn.uskPublic).toEqual(st.list.uskPublic);

      // The old phone's session is dead on the server, and it can prove it was removed.
      expect(await status(oldPhone.deps.accountsApi.getDeviceLists(reg.auth.userId, 1))).toBe(401);
      expect(await isThisDeviceRemoved({ own: oldOwn, accountsApi: oldPhone.deps.accountsApi, knownLatest: before[before.length - 1]! })).toBe(true);
    },
    T,
  );

  it(
    "a wrong code or a missing passphrase finds no account and changes nothing",
    async () => {
      const oldPhone = newPhone();
      const reg = await register(oldPhone, "secret-pass");
      switchPhone();
      const newer = newPhone();
      await expect(
        recoverOnThisPhone({ ...newer.deps, recoveryEntropy: reg.recoveryEntropy.slice(), deviceName: "x", appPin: pin() }),
      ).rejects.toBeInstanceOf(RecoveryError);
      await expect(
        recoverOnThisPhone({ ...newer.deps, recoveryEntropy: generateRecoveryEntropy(), passphrase: "secret-pass", deviceName: "x", appPin: pin() }),
      ).rejects.toMatchObject({ code: "NO_ACCOUNT" });
      expect(await newer.deps.ownIdentityStore.get()).toBeNull();
      const own = (await oldPhone.deps.ownIdentityStore.get())!;
      const chain = await fetchVerifiedChain(oldPhone.deps.accountsApi, reg.auth.userId, own.mikPublic);
      expect(chain).toHaveLength(1);
    },
    T,
  );
});

describe("signed self-removal (server E2E)", () => {
  it(
    "the account's only phone does not sign an empty list (server logout only) and is not reported as removed",
    async () => {
      const p = newPhone();
      const reg = await register(p);
      const own = (await p.deps.ownIdentityStore.get())!;
      const known = await fetchVerifiedChain(p.deps.accountsApi, reg.auth.userId, own.mikPublic);
      expect(await signSelfRemoval({ own, accountsApi: p.deps.accountsApi, hardwareKeys: p.deps.hardwareKeys })).toBe("last-device");
      expect(await fetchVerifiedChain(p.deps.accountsApi, reg.auth.userId, own.mikPublic)).toHaveLength(known.length);
      expect(await isThisDeviceRemoved({ own, accountsApi: p.deps.accountsApi, knownLatest: known[known.length - 1]! })).toBe(false);
    },
    T,
  );
});

/** A second phone on `home`'s account (MIK instant add), logged in; its DB key stays out of SecureStore. */
async function linkSecond(home: Phone, reg: Awaited<ReturnType<typeof register>>) {
  const other = newPhone();
  await other.phone.db.open(`other-db-${crypto.randomUUID()}`);
  const own = (await home.deps.ownIdentityStore.get())!;
  const linked = await linkTestIdentity(
    { engine: other.deps.crypto, ...other.deps },
    { recoveryEntropy: reg.recoveryEntropy, own, hardwareKeys: home.deps.hardwareKeys, username: reg.username, accountsApi: home.deps.accountsApi },
  );
  await other.deps.authStore.setTokens(linked.auth);
  return { other, linked };
}

function signOutDeps(p: Phone, signSelf: () => Promise<unknown>) {
  const wiped: string[] = [];
  return {
    wiped,
    deps: {
      authApi: p.deps.authApi,
      signSelfRemoval: signSelf,
      authStore: p.deps.authStore,
      pendingRevokes: new MemoryPendingRevokeStore(),
      stopSync: async () => void wiped.push("stop-sync"),
      db: { deleteDatabase: async () => void wiped.push("delete-database") },
      kekManager: { wipeKek: async () => void wiped.push("wipe-kek") },
      wipeMedia: async () => void wiped.push("wipe-media"),
      resetStores: async () => void wiped.push("reset-stores"),
    },
  };
}

describe("logout signs the device's own removal (server E2E)", () => {
  it(
    "a linked phone logging out removes itself from the signed list; the other phone sees it gone and keeps working",
    async () => {
      const home = newPhone();
      const reg = await register(home);
      const { other, linked } = await linkSecond(home, reg);
      const otherOwn = linked.own;
      const { deps, wiped } = signOutDeps(other, () =>
        signSelfRemoval({ own: otherOwn, accountsApi: other.deps.accountsApi, hardwareKeys: other.deps.hardwareKeys, deviceListStore: other.deps.deviceListStore }),
      );
      const res = await destructiveSignOut(deps);
      expect(res.selfRemoval).toBe("signed");
      expect(res.server).toBe("revoked");
      expect(wiped).toContain("delete-database");

      const homeOwn = (await home.deps.ownIdentityStore.get())!;
      const chain = await fetchVerifiedChain(home.deps.accountsApi, reg.auth.userId, homeOwn.mikPublic);
      const last = chain[chain.length - 1]!;
      expect(last.signer).toEqual({ kind: "DSK", deviceId: otherOwn.deviceId });
      expect(last.list.devices.map((d) => d.deviceId)).toEqual([reg.auth.deviceId]);
      expect(await status(home.deps.accountsApi.getDeviceLists(reg.auth.userId, 1))).toBe(200);
      // The signed removal itself revoked the leaving phone's tokens.
      expect(await status(other.deps.accountsApi.getDeviceLists(reg.auth.userId, 1))).toBe(401);
    },
    T,
  );

  it(
    "a phone removed with the recovery code from another phone verifies its removal and wipes itself; an intact phone never does",
    async () => {
      const home = newPhone();
      const reg = await register(home);
      const { other, linked } = await linkSecond(home, reg);

      let homeWiped = 0;
      const homeCheck = () =>
        wipeIfRemoved({ ownIdentityStore: home.deps.ownIdentityStore, deviceListStore: home.deps.deviceListStore, accountsApi: home.deps.accountsApi, wipe: async () => void homeWiped++ });
      expect(await homeCheck()).toBe(false);

      const { revokeDeviceWithMik } = await import("@/lib/identity/device-linking");
      await revokeDeviceWithMik(
        { accountsApi: other.deps.accountsApi, own: linked.own, hardwareKeys: other.deps.hardwareKeys, ownIdentityStore: other.deps.ownIdentityStore, deviceListStore: other.deps.deviceListStore, submit: other.deps.accountsApi },
        reg.auth.deviceId,
        { entropy: reg.recoveryEntropy.slice() },
      );
      expect(await status(home.deps.accountsApi.getDeviceLists(reg.auth.userId, 1))).toBe(401);
      expect(await homeCheck()).toBe(true);
      expect(homeWiped).toBe(1);

      let otherWiped = 0;
      expect(
        await wipeIfRemoved({ ownIdentityStore: other.deps.ownIdentityStore, deviceListStore: other.deps.deviceListStore, accountsApi: other.deps.accountsApi, wipe: async () => void otherWiped++ }),
      ).toBe(false);
      expect(otherWiped).toBe(0);
    },
    T,
  );
});
