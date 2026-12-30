/**
 * registration.ts (Phase 1 step 7): app lock (ensureKek — unchanged), MIK registration, "sign in
 * on this phone" and the ApiClient re-login hook. Every test builds its own phone (memory stores,
 * simulated hardware, real libsignal keys), its own fake identity server and a fresh recovery code.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import * as SecureStore from "expo-secure-store";
import {
  __resetBiometricStub,
  __setBiometricStub,
  SecurityLevel,
} from "expo-local-authentication";

import { ApiError } from "@/lib/api/api-client";
import { AppAuthError } from "@/lib/auth/app-auth-error";
import {
  AccountFlowError,
  createChallengeReauthenticator,
  ensureKek,
  recoverOnThisPhone,
  registerUser,
  signInOnThisPhone,
} from "@/lib/auth/registration";
import type { RegistrationStage } from "@/lib/auth/registration-progress";
import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import { LibSignalAdapter } from "@/lib/crypto/libsignal-adapter";
import { KekManager } from "@/lib/db/kek-manager";
import { revealUskSeed } from "@/lib/identity/account-setup";
import { bytesEqual } from "@/lib/identity/bytes";
import { decodeSignedDeviceList } from "@/lib/identity/codec";
import { deriveDeviceListState, openDeviceName } from "@/lib/identity/device-list";
import { DSK_ALIAS, HardwareKeys } from "@/lib/identity/hardware-keys";
import { HardwareWrappedCryptoKeyStore, IdentityKeyProtector } from "@/lib/identity/identity-key-protector";
import { deriveMik } from "@/lib/identity/mik";
import { generateRecoveryEntropy } from "@/lib/identity/recovery-code";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { base64ToBytes } from "@/lib/crypto/encoding";
import { MemoryAuthStore } from "@/lib/session/memory-auth-store";
import { FakeIdentityServer } from "@/lib/test/fake-identity-server";
import { useFastPinKdf, useRealPinKdf } from "@/lib/test/fast-pin-kdf";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";
import { createMemoryPhone } from "@/lib/test/memory-phone";

function setSecureStoreBiometric(value: boolean) {
  (
    SecureStore as { __setCanUseBiometricAuthentication?: (v: boolean) => void }
  ).__setCanUseBiometricAuthentication?.(value);
}

const ORIGIN = "gdot-chat";
const pinFor = () => `pin-${crypto.randomUUID().slice(0, 8)}!!`;
const usernameFor = (l: string) => `${l}_${crypto.randomUUID().slice(0, 8)}`;

function noBiometrics() {
  setSecureStoreBiometric(false);
  __setBiometricStub({ enrolled: false, level: SecurityLevel.NONE });
}
function strongBiometrics() {
  setSecureStoreBiometric(true);
  __setBiometricStub({ hasHardware: true, enrolled: true, level: SecurityLevel.BIOMETRIC_STRONG });
}

/** One phone: memory DB + stores, simulated secure hardware, real libsignal, real KEK manager. */
function newPhone(server: FakeIdentityServer) {
  const phone = createMemoryPhone();
  const hardwareKeys = new HardwareKeys({
    native: new MemoryNativeKeyBackend("SE"),
    software: new SoftwareKeyBackend(new MemorySecretStorage()),
  });
  const cryptoKeyStore = new HardwareWrappedCryptoKeyStore(phone.stores.cryptoKeyStore, new IdentityKeyProtector(hardwareKeys));
  const authStore = new MemoryAuthStore();
  const kekManager = new KekManager();
  const deps = {
    authApi: server.authApi,
    accountsApi: server.accountsApi,
    crypto: new LibSignalAdapter(phone.stores.identityStore, cryptoKeyStore, phone.stores.sessionStore),
    hardwareKeys,
    authStore,
    kekManager,
    db: phone.db,
    identityStore: phone.stores.identityStore,
    cryptoKeyStore,
    ownIdentityStore: phone.stores.ownIdentityStore,
    deviceListStore: phone.stores.deviceListStore,
    loginOrigin: ORIGIN,
  };
  return { phone, hardwareKeys, cryptoKeyStore, authStore, kekManager, deps };
}

// Real Argon2id takes seconds per PIN on a busy machine and pushed these tests past the 5 s
// timeout; the real KDF has its own tests (pin-argon2, kek-manager-argon2).
beforeEach(() => {
  useFastPinKdf();
});

afterEach(() => {
  useRealPinKdf();
});

describe("ensureKek (app lock; PIN required since round 5)", () => {
  beforeEach(() => {
    (SecureStore as { __resetSecureStoreStub?: () => void }).__resetSecureStoreStub?.();
    __resetBiometricStub();
  });

  it("ensureKek with PIN creates wrapped KEK when biometrics unavailable", async () => {
    __setBiometricStub({ enrolled: false, level: SecurityLevel.NONE });
    const kek = new KekManager();
    const pin = `pin-${crypto.randomUUID().slice(0, 8)}!!`;
    await ensureKek(kek, pin);
    expect(await kek.hasKek()).toBe(true);
    expect(await kek.getLockMode()).toBe("pin");
  });

  it("ensureKek throws PIN_REQUIRED without pin or biometrics", async () => {
    __setBiometricStub({ enrolled: false });
    await expect(ensureKek(new KekManager())).rejects.toBeInstanceOf(
      AppAuthError,
    );
  });


  it("ensureKek uses PIN path when SecureStore says yes but nothing is enrolled", async () => {
    setSecureStoreBiometric(true);
    __setBiometricStub({
      hasHardware: true,
      enrolled: false,
      level: SecurityLevel.NONE,
    });
    const kek = new KekManager();
    await expect(ensureKek(kek)).rejects.toMatchObject({ code: "PIN_REQUIRED" });
    const pin = `pin-${crypto.randomUUID().slice(0, 8)}!!`;
    await ensureKek(kek, pin);
    expect(await kek.getLockMode()).toBe("pin");
  });

  it("ensureKek uses PIN path for weak-only biometrics", async () => {
    setSecureStoreBiometric(true);
    __setBiometricStub({
      hasHardware: true,
      enrolled: true,
      level: SecurityLevel.BIOMETRIC_WEAK,
    });
    const kek = new KekManager();
    await expect(ensureKek(kek)).rejects.toMatchObject({ code: "PIN_REQUIRED" });
    const pin = `pin-${crypto.randomUUID().slice(0, 8)}!!`;
    await ensureKek(kek, pin);
    expect(await kek.getLockMode()).toBe("pin");
  });

  it("ensureKek requires a PIN even when a strong biometric is enrolled (round 5)", async () => {
    setSecureStoreBiometric(true);
    __setBiometricStub({
      hasHardware: true,
      enrolled: true,
      level: SecurityLevel.BIOMETRIC_STRONG,
    });
    const kek = new KekManager();
    await expect(ensureKek(kek)).rejects.toMatchObject({ code: "PIN_REQUIRED" });
    expect(await kek.hasKek()).toBe(false);
    await ensureKek(kek, pinFor());
    expect(await kek.getLockMode()).toBe("pin");
  });

  it("ensureKek with the fingerprint option: PIN KEK plus the fingerprint shortcut", async () => {
    strongBiometrics();
    const kek = new KekManager();
    const pin = pinFor();
    await ensureKek(kek, pin, { biometric: true });
    expect(await kek.getLockMode()).toBe("pin_biometric");
    const hex = await kek.getPassphraseForDb();
    kek.clearCachedPassphrase();
    expect(await kek.getPassphraseForDb({ pin })).toBe(hex);
  });

  it("ensureKek: a failing fingerprint keeps the PIN-only KEK (never fingerprint-only)", async () => {
    strongBiometrics();
    const inner = new KekManager();
    const calls: { pin: string; biometric?: boolean }[] = [];
    const kekManager = {
      ...Object.fromEntries(
        (["hasKek", "getLockMode", "getPassphraseForDb", "enableBiometric", "disableBiometric", "canUseBiometric", "clearCachedPassphrase", "hasCachedPassphrase", "wipeKek"] as const).map(
          (k) => [k, (...a: unknown[]) => (inner[k] as (...x: unknown[]) => unknown).apply(inner, a)],
        ),
      ),
      createKek: async (pin: string, opts?: { biometric?: boolean }) => {
        calls.push({ pin, biometric: opts?.biometric });
        // The biometric write fails on this phone → PIN only.
        return inner.createKek(pin);
      },
    } as unknown as KekManager;
    const pin = pinFor();
    await ensureKek(kekManager, pin, { biometric: true });
    expect(calls).toEqual([{ pin, biometric: true }]);
    expect(await inner.getLockMode()).toBe("pin");
  });

  it("ensureKek is a no-op when a KEK already exists", async () => {
    noBiometrics();
    const kek = new KekManager();
    const pin = pinFor();
    await ensureKek(kek, pin);
    const hex = await kek.getPassphraseForDb();
    await ensureKek(kek, pinFor());
    kek.clearCachedPassphrase();
    expect(await kek.getPassphraseForDb({ pin })).toBe(hex);
  });

  it("getPassphraseForDb throws KEK_MISSING when lock mode is none", async () => {
    __setBiometricStub({ enrolled: false, level: SecurityLevel.NONE });
    const kek = new KekManager();
    expect(await kek.getLockMode()).toBe("none");
    await expect(kek.getPassphraseForDb()).rejects.toMatchObject({
      code: "KEK_MISSING",
    });
  });
});

describe("registerUser (MIK + DSK + signed device list + challenge login, no password)", () => {
  beforeEach(async () => {
    await ensureSignalInitialized();
    (SecureStore as { __resetSecureStoreStub?: () => void }).__resetSecureStoreStub?.();
    __resetBiometricStub();
  });

  it("app-PIN phone: creates the account, stores the identity hierarchy, logs in by challenge", async () => {
    noBiometrics();
    const server = new FakeIdentityServer();
    const p = newPhone(server);
    const entropy = generateRecoveryEntropy();
    const username = usernameFor("Reg");
    const auth = await registerUser({ ...p.deps, username, recoveryEntropy: entropy, deviceName: "Pixel", appPin: pinFor() });

    // App lock: a PIN KEK; DB open and left open for /lock.
    expect(await p.kekManager.getLockMode()).toBe("pin");
    expect(p.phone.db.isOpen()).toBe(true);
    // Server account: v1 MIK-signed with exactly this phone, MIK = the one behind the recovery code.
    const chain = server.chain(auth.userId);
    expect(chain).toHaveLength(1);
    const mik = await deriveMik(entropy);
    expect(bytesEqual(chain[0]!.list.mikPublic, mik.publicKey)).toBe(true);
    mik.destroy();
    // No password anywhere in what was sent.
    expect(JSON.stringify(server.log)).not.toMatch(/password/i);
    // Local: identity + keys + own identity + verified device list v1.
    const local = await p.phone.stores.identityStore.getLocalIdentity();
    expect(local).toMatchObject({ userId: auth.userId, deviceId: auth.deviceId, username: username.toLowerCase() });
    const own = (await p.phone.stores.ownIdentityStore.get())!;
    expect(own).toMatchObject({ userId: auth.userId, deviceId: auth.deviceId, dskAlias: DSK_ALIAS, hwLevel: "SE" });
    expect(bytesEqual(own.dskPublic, (await p.hardwareKeys.signingPublicKey(DSK_ALIAS))!)).toBe(true);
    const stored = await p.phone.stores.deviceListStore.chain(auth.userId);
    const state = deriveDeviceListState(stored.map((s) => s.signed), { now: Date.now, pinnedMik: own.mikPublic });
    expect(state.ok && state.active.map((d) => d.deviceId)).toEqual([auth.deviceId]);
    // USK private key is hardware-wrapped; only this phone's hardware opens it (and the device name).
    const usk = await revealUskSeed(p.hardwareKeys, own);
    expect(openDeviceName(usk, auth.deviceId, stored[0]!.signed.list.devices[0]!.encName)).toBe("Pixel");
    const other = newPhone(server);
    await expect(revealUskSeed(other.hardwareKeys, own)).rejects.toThrow();
    // Identity private key is stored wrapped (not the raw 32 bytes).
    const raw = await p.phone.stores.cryptoKeyStore.getIdentityPrivateKey();
    expect(raw!.length).toBeGreaterThan(32);
    // Tokens from the challenge login.
    expect(await p.authStore.getAccessToken()).toBe(auth.accessToken);
    expect(await p.authStore.getDeviceId()).toBe(auth.deviceId);
  });

  it("strong-biometric phone: the PIN is still required; fingerprint is added on top when asked", async () => {
    strongBiometrics();
    const server = new FakeIdentityServer();
    const p = newPhone(server);
    await expect(
      registerUser({ ...p.deps, username: usernameFor("bio"), recoveryEntropy: generateRecoveryEntropy(), deviceName: "iPhone" }),
    ).rejects.toMatchObject({ code: "PIN_REQUIRED" });
    expect(server.log).toEqual([]);
    const pin = pinFor();
    const auth = await registerUser({
      ...p.deps,
      username: usernameFor("bio"),
      recoveryEntropy: generateRecoveryEntropy(),
      deviceName: "iPhone",
      appPin: pin,
      enableBiometric: true,
    });
    expect(await p.kekManager.getLockMode()).toBe("pin_biometric");
    expect(server.chain(auth.userId)).toHaveLength(1);
    // Either factor opens the same DB key.
    const hex = await p.kekManager.getPassphraseForDb();
    p.kekManager.clearCachedPassphrase();
    expect(await p.kekManager.getPassphraseForDb({ pin })).toBe(hex);
  });

  it("no biometric and no PIN: PIN_REQUIRED before anything reaches the server or the hardware", async () => {
    noBiometrics();
    const server = new FakeIdentityServer();
    const p = newPhone(server);
    await expect(
      registerUser({ ...p.deps, username: usernameFor("nopin"), recoveryEntropy: generateRecoveryEntropy(), deviceName: "x" }),
    ).rejects.toMatchObject({ code: "PIN_REQUIRED" });
    expect(server.log).toEqual([]);
    expect(await p.hardwareKeys.ownerOf(DSK_ALIAS)).toBeNull();
  });

  it("username taken: nothing saved locally; another username works with the SAME recovery code", { timeout: 60_000 }, async () => {
    noBiometrics();
    const server = new FakeIdentityServer();
    const first = newPhone(server);
    const taken = usernameFor("taken");
    await registerUser({ ...first.deps, username: taken, recoveryEntropy: generateRecoveryEntropy(), deviceName: "a", appPin: pinFor() });
    // The other phone has its own (empty) secure storage.
    (SecureStore as { __resetSecureStoreStub?: () => void }).__resetSecureStoreStub?.();
    noBiometrics();

    const p = newPhone(server);
    const pin = pinFor();
    const entropy = generateRecoveryEntropy();
    const err = await registerUser({ ...p.deps, username: taken.toUpperCase(), recoveryEntropy: entropy, deviceName: "b", appPin: pin }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(409);
    expect(await p.phone.stores.identityStore.getLocalIdentity()).toBeNull();
    expect(await p.phone.stores.ownIdentityStore.get()).toBeNull();
    // The abandoned attempt's hardware key is removed immediately.
    expect(await p.hardwareKeys.signingPublicKey(DSK_ALIAS)).toBeNull();

    // Retry (same KEK / PIN, same recovery code): works with a fresh DSK.
    const auth = await registerUser({ ...p.deps, username: usernameFor("free"), recoveryEntropy: entropy, deviceName: "b", appPin: pin });
    const mik = await deriveMik(entropy);
    expect(bytesEqual(server.chain(auth.userId)[0]!.list.mikPublic, mik.publicKey)).toBe(true);
    mik.destroy();
    expect((await p.hardwareKeys.signingPublicKey(DSK_ALIAS))!).not.toBeNull();
    expect(bytesEqual((await p.hardwareKeys.signingPublicKey(DSK_ALIAS))!, (await p.deps.ownIdentityStore.get())!.dskPublic)).toBe(true);
  });

  it("refuses to register over an account that is already on this phone", async () => {
    noBiometrics();
    const server = new FakeIdentityServer();
    const p = newPhone(server);
    const pin = pinFor();
    await registerUser({ ...p.deps, username: usernameFor("one"), recoveryEntropy: generateRecoveryEntropy(), deviceName: "a", appPin: pin });
    const before = server.log.length;
    await expect(
      registerUser({ ...p.deps, username: usernameFor("two"), recoveryEntropy: generateRecoveryEntropy(), deviceName: "a", appPin: pin }),
    ).rejects.toMatchObject({ code: "PHONE_HAS_ACCOUNT" });
    expect(server.log.length).toBe(before);
  });

  it("a recovery passphrase changes the MIK (25th word)", async () => {
    noBiometrics();
    const server = new FakeIdentityServer();
    const p = newPhone(server);
    const entropy = generateRecoveryEntropy();
    const auth = await registerUser({ ...p.deps, username: usernameFor("pp"), recoveryEntropy: entropy, passphrase: "correct horse", deviceName: "a", appPin: pinFor() });
    const withPp = await deriveMik(entropy, "correct horse");
    const without = await deriveMik(entropy);
    const mikPub = server.chain(auth.userId)[0]!.list.mikPublic;
    expect(bytesEqual(mikPub, withPp.publicKey)).toBe(true);
    expect(bytesEqual(mikPub, without.publicKey)).toBe(false);
    withPp.destroy();
    without.destroy();
  });
});

describe("signInOnThisPhone (existing app lock → challenge login)", () => {
  beforeEach(async () => {
    await ensureSignalInitialized();
    (SecureStore as { __resetSecureStoreStub?: () => void }).__resetSecureStoreStub?.();
    __resetBiometricStub();
  });

  async function registeredPhone(pin?: string) {
    const server = new FakeIdentityServer();
    const p = newPhone(server);
    const auth = await registerUser({ ...p.deps, username: usernameFor("si"), recoveryEntropy: generateRecoveryEntropy(), deviceName: "a", appPin: pin });
    // Session gone (expired / cleared); the app restarts (DB closed, KEK cache dropped).
    await p.authStore.clear();
    await p.phone.db.close();
    p.kekManager.clearCachedPassphrase();
    p.cryptoKeyStore.forgetCachedIdentityKey();
    return { server, p, auth };
  }

  it("app-PIN lock: PIN_REQUIRED without the PIN, wrong PIN fails, right PIN signs in", async () => {
    noBiometrics();
    const pin = pinFor();
    const { p, auth } = await registeredPhone(pin);
    await expect(signInOnThisPhone(p.deps)).rejects.toMatchObject({ code: "PIN_REQUIRED" });
    await expect(signInOnThisPhone({ ...p.deps, appPin: `${pin}x` })).rejects.toBeInstanceOf(AppAuthError);
    expect(await p.authStore.getAccessToken()).toBeNull();
    const again = await signInOnThisPhone({ ...p.deps, appPin: pin });
    expect(again.deviceId).toBe(auth.deviceId);
    expect(again.userId).toBe(auth.userId);
    expect(await p.authStore.getAccessToken()).toBe(again.accessToken);
    // The app lock is untouched (same PIN KEK).
    expect(await p.kekManager.getLockMode()).toBe("pin");
  });

  it("PIN + fingerprint lock: signs in with the fingerprint (no PIN) or with the PIN", async () => {
    strongBiometrics();
    const pin = pinFor();
    const server = new FakeIdentityServer();
    const p = newPhone(server);
    const auth = await registerUser({ ...p.deps, username: usernameFor("si"), recoveryEntropy: generateRecoveryEntropy(), deviceName: "a", appPin: pin, enableBiometric: true });
    await p.authStore.clear();
    await p.phone.db.close();
    p.kekManager.clearCachedPassphrase();
    p.cryptoKeyStore.forgetCachedIdentityKey();
    const again = await signInOnThisPhone(p.deps);
    expect(again.deviceId).toBe(auth.deviceId);
    // Restart again: the PIN alone also works with the fingerprint enabled.
    await p.authStore.clear();
    await p.phone.db.close();
    p.kekManager.clearCachedPassphrase();
    p.cryptoKeyStore.forgetCachedIdentityKey();
    const viaPin = await signInOnThisPhone({ ...p.deps, appPin: pin });
    expect(viaPin.deviceId).toBe(auth.deviceId);
  });

  it("no account on this phone: NO_LOCAL_ACCOUNT (no KEK is created)", async () => {
    noBiometrics();
    const p = newPhone(new FakeIdentityServer());
    await expect(signInOnThisPhone({ ...p.deps, appPin: pinFor() })).rejects.toMatchObject({ code: "NO_LOCAL_ACCOUNT" });
    expect(await p.kekManager.hasKek()).toBe(false);
  });

  it("a device the account removed gets DEVICE_NOT_ACCEPTED and clears cached own device_lists (P2-10)", async () => {
    noBiometrics();
    const pin = pinFor();
    const { server, p, auth } = await registeredPhone(pin);
    // Seed another user's cached device list to verify only own.userId is cleared.
    const ownLatest = (await p.phone.stores.deviceListStore.latest(auth.userId))!;
    const otherUserId = crypto.randomUUID();
    await p.phone.stores.deviceListStore.save(otherUserId, ownLatest.signed, Date.now());
    expect((await p.phone.stores.deviceListStore.chain(auth.userId)).length).toBeGreaterThan(0);

    server.forgetDevice(auth.deviceId);
    const err = await signInOnThisPhone({ ...p.deps, appPin: pin }).catch((e) => e);
    expect(err).toBeInstanceOf(AccountFlowError);
    expect((err as AccountFlowError).code).toBe("DEVICE_NOT_ACCEPTED");
    expect(await p.phone.stores.deviceListStore.chain(auth.userId)).toEqual([]);
    expect(await p.phone.stores.deviceListStore.latest(auth.userId)).toBeNull();
    expect((await p.phone.stores.deviceListStore.chain(otherUserId)).length).toBe(1);
  });

  it("a stolen identity key without this phone's hardware DSK cannot sign in", async () => {
    noBiometrics();
    const pin = pinFor();
    const { server, p } = await registeredPhone(pin);
    // Same DB contents, different secure hardware (a cloned phone image).
    const clone = newPhone(server);
    await expect(signInOnThisPhone({ ...p.deps, hardwareKeys: clone.hardwareKeys, appPin: pin })).rejects.toThrow();
  });
});

describe("createChallengeReauthenticator (ApiClient re-login hook)", () => {
  beforeEach(async () => {
    await ensureSignalInitialized();
    (SecureStore as { __resetSecureStoreStub?: () => void }).__resetSecureStoreStub?.();
    __resetBiometricStub();
  });

  it("re-logs in only while the app is unlocked and the DB is open", async () => {
    noBiometrics();
    const server = new FakeIdentityServer();
    const p = newPhone(server);
    const auth = await registerUser({ ...p.deps, username: usernameFor("re"), recoveryEntropy: generateRecoveryEntropy(), deviceName: "a", appPin: pinFor() });
    let unlocked = true;
    const reauth = createChallengeReauthenticator({ ...p.deps, isUnlocked: () => unlocked });
    const fresh = await reauth(server.authApi);
    expect(fresh?.deviceId).toBe(auth.deviceId);
    expect(fresh?.refreshToken).not.toBe(auth.refreshToken);
    unlocked = false;
    expect(await reauth(server.authApi)).toBeNull();
    unlocked = true;
    await p.phone.db.close();
    expect(await reauth(server.authApi)).toBeNull();
  });

  it("returns null on a phone without an account", async () => {
    const p = newPhone(new FakeIdentityServer());
    await p.phone.db.open("x");
    const reauth = createChallengeReauthenticator(p.deps);
    expect(await reauth(new FakeIdentityServer().authApi)).toBeNull();
  });
});

// The wire list the server stored decodes to the same bytes the phone keeps.
describe("device list wire format", () => {
  beforeEach(async () => {
    await ensureSignalInitialized();
    (SecureStore as { __resetSecureStoreStub?: () => void }).__resetSecureStoreStub?.();
    __resetBiometricStub();
  });
  it("server copy == local copy", async () => {
    noBiometrics();
    const server = new FakeIdentityServer();
    const p = newPhone(server);
    const auth = await registerUser({ ...p.deps, username: usernameFor("w"), recoveryEntropy: generateRecoveryEntropy(), deviceName: "a", appPin: pinFor() });
    const [dto] = await server.accountsApi.getDeviceLists(auth.userId);
    const fromServer = decodeSignedDeviceList(base64ToBytes(dto!.signedDeviceListBase64));
    const local = (await p.phone.stores.deviceListStore.latest(auth.userId))!;
    expect(bytesEqual(fromServer.body, local.signed.body)).toBe(true);
  });
});

describe("registration progress stages", () => {
  const STAGES: RegistrationStage[] = ["securing-pin", "creating-keys", "registering-account"];

  beforeEach(async () => {
    await ensureSignalInitialized();
    (SecureStore as { __resetSecureStoreStub?: () => void }).__resetSecureStoreStub?.();
    __resetBiometricStub();
    noBiometrics();
  });

  it("reports each stage once, in order, switching to registering before the server call", async () => {
    const server = new FakeIdentityServer();
    const p = newPhone(server);
    const events: string[] = [];
    await registerUser({
      ...p.deps,
      accountsApi: {
        createAccount: (body) => {
          events.push("server");
          return server.accountsApi.createAccount(body);
        },
      },
      username: usernameFor("stage"),
      recoveryEntropy: generateRecoveryEntropy(),
      deviceName: "Pixel",
      appPin: pinFor(),
      onStage: (s) => events.push(s),
    });
    expect(events).toEqual([...STAGES, "server"]);
  });

  it("reports the same stages during recovery", async () => {
    const server = new FakeIdentityServer();
    const entropy = generateRecoveryEntropy();
    const auth = await registerUser({ ...newPhone(server).deps, username: usernameFor("rec"), recoveryEntropy: entropy.slice(), deviceName: "Old", appPin: pinFor() });
    const stages: RegistrationStage[] = [];
    (SecureStore as { __resetSecureStoreStub?: () => void }).__resetSecureStoreStub?.();
    const rec = await recoverOnThisPhone({ ...newPhone(server).deps, recoveryEntropy: entropy.slice(), deviceName: "New", appPin: pinFor(), onStage: (s) => stages.push(s) });
    expect(rec.userId).toBe(auth.userId);
    expect(stages).toEqual(STAGES);
  });

  it("stops at securing-pin without a PIN and survives a throwing listener", async () => {
    const server = new FakeIdentityServer();
    const p = newPhone(server);
    const base = { ...p.deps, username: usernameFor("err"), recoveryEntropy: generateRecoveryEntropy(), deviceName: "Pixel" };
    const stages: RegistrationStage[] = [];
    await expect(registerUser({ ...base, onStage: (s) => stages.push(s) })).rejects.toMatchObject({ code: "PIN_REQUIRED" });
    expect(stages).toEqual(["securing-pin"]);
    const auth = await registerUser({ ...base, appPin: pinFor(), onStage: () => { throw new Error("listener"); } });
    expect(auth.userId).toBeTruthy();
  });
});
