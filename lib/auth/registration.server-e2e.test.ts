/**
 * Step 7 end to end against the real API (identity flag on, no passwords): the app's own
 * registerUser / signInOnThisPhone / ApiClient re-login, on simulated phones with real libsignal,
 * real KEK manager (app lock: biometric or app PIN) and simulated secure hardware. Every test
 * makes its own accounts and phones.
 *  - biometric and app-PIN registrations both chat 1:1 and in a group (parity);
 *  - a taken username is retried with the same recovery code, and that code owns the account;
 *  - "Sign in on this phone" after the session is gone; a MIK-revoked phone is refused;
 *  - a dead refresh token is healed by a challenge re-login, but never while the app is locked.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import * as SecureStore from "expo-secure-store";
import { __resetBiometricStub, __setBiometricStub, SecurityLevel } from "expo-local-authentication";

import { ApiClient, ApiError } from "@/lib/api/api-client";
import { AccountsApi } from "@/lib/api/accounts-api";
import { AuthApi } from "@/lib/api/auth-api";
import { DevicesApi } from "@/lib/api/devices-api";
import { registrationErrorMessage } from "@/lib/auth/account-flows";
import { createChallengeReauthenticator, registerUser, signInOnThisPhone } from "@/lib/auth/registration";
import { isValidUsername, normalizeUsername, USERNAME_RULE_MESSAGE } from "@/lib/auth/username";
import { ensureConversation } from "@/lib/auth/start-conversation";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import { LibSignalAdapter } from "@/lib/crypto/libsignal-adapter";
import { KekManager } from "@/lib/db/kek-manager";
import { deriveDeviceListState, mikRevokeDevice } from "@/lib/identity/device-list";
import { HardwareKeys } from "@/lib/identity/hardware-keys";
import { HardwareWrappedCryptoKeyStore, IdentityKeyProtector } from "@/lib/identity/identity-key-protector";
import { deriveMik, withMik } from "@/lib/identity/mik";
import { generateRecoveryEntropy } from "@/lib/identity/recovery-code";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { MemoryAuthStore } from "@/lib/session/memory-auth-store";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";
import { fetchVerifiedChain, linkTestIdentity, TEST_LOGIN_ORIGIN } from "@/lib/test/identity-fixtures";
import { createMemoryPhone } from "@/lib/test/memory-phone";
import { hideGlobalRandomUUID, UUID_V4 } from "@/lib/test/hide-global-random-uuid";
import { createClientStack, pumpAll, uniqueUsername, type ClientStack } from "@/lib/test/server-e2e/client-stack";

const T = 180_000;
const stub = SecureStore as typeof SecureStore & {
  __resetSecureStoreStub(): void;
  __setCanUseBiometricAuthentication(v: boolean): void;
};

function noBiometrics() {
  stub.__setCanUseBiometricAuthentication(false);
  __setBiometricStub({ enrolled: false, level: SecurityLevel.NONE });
}
function strongBiometrics() {
  stub.__setCanUseBiometricAuthentication(true);
  __setBiometricStub({ hasHardware: true, enrolled: true, level: SecurityLevel.BIOMETRIC_STRONG });
}

/** One install of the app on a fresh phone. */
function newPhone() {
  const phone = createMemoryPhone();
  const authStore = new MemoryAuthStore();
  const hardwareKeys = new HardwareKeys({
    native: new MemoryNativeKeyBackend("STRONGBOX"),
    software: new SoftwareKeyBackend(new MemorySecretStorage()),
  });
  const cryptoKeyStore = new HardwareWrappedCryptoKeyStore(phone.stores.cryptoKeyStore, new IdentityKeyProtector(hardwareKeys));
  const client = new ApiClient(authStore);
  const kekManager = new KekManager();
  const deps = {
    authApi: new AuthApi(client),
    accountsApi: new AccountsApi(client),
    crypto: new LibSignalAdapter(phone.stores.identityStore, cryptoKeyStore, phone.stores.sessionStore),
    hardwareKeys,
    authStore,
    kekManager,
    db: phone.db,
    identityStore: phone.stores.identityStore,
    cryptoKeyStore,
    ownIdentityStore: phone.stores.ownIdentityStore,
    deviceListStore: phone.stores.deviceListStore,
    loginOrigin: TEST_LOGIN_ORIGIN,
  };
  return { phone, client, deps };
}
type Phone = ReturnType<typeof newPhone>;

async function register(p: Phone, opts: { appPin?: string; username?: string; entropy?: Uint8Array; enableBiometric?: boolean } = {}) {
  const username = opts.username ?? uniqueUsername("reg");
  const recoveryEntropy = opts.entropy ?? generateRecoveryEntropy();
  const auth = await registerUser({ ...p.deps, username, recoveryEntropy: recoveryEntropy.slice(), deviceName: "e2e phone", appPin: opts.appPin, enableBiometric: opts.enableBiometric });
  return { auth, username, recoveryEntropy };
}

/** Wrap a registered app phone as a harness stack (same stores, same hardware) to chat. */
async function asStack(p: Phone, label: string, username: string): Promise<ClientStack> {
  const auth = {
    accessToken: (await p.deps.authStore.getAccessToken())!,
    refreshToken: (await p.deps.authStore.getRefreshToken())!,
    accessTokenExpiresAt: (await p.deps.authStore.getAccessTokenExpiresAt())!,
    userId: (await p.deps.authStore.getUserId())!,
    deviceId: (await p.deps.authStore.getDeviceId())!,
  };
  return createClientStack(label, {
    existing: { stores: p.phone.stores, authStore: p.deps.authStore, auth, username },
    hardwareKeys: p.deps.hardwareKeys,
  });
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

async function befriend(...stacks: ClientStack[]) {
  for (const a of stacks)
    for (const b of stacks)
      if (a !== b && a.userId !== b.userId)
        await ensureConversation({ conversationStore: a.conversationStore, peerUserId: b.userId, peerUsername: b.username, peerDeviceId: b.deviceId });
}

async function sendDirect(from: ClientStack, to: ClientStack, text: string) {
  const conv = await ensureConversation({ conversationStore: from.conversationStore, peerUserId: to.userId, peerUsername: to.username, peerDeviceId: to.deviceId });
  await from.syncService.sendOutgoing(conv.id, text);
}

const incoming = (s: ClientStack) => [...s.messageStore.messages.values()].filter((m) => m.direction === "incoming").map((m) => m.plaintext);

beforeEach(async () => {
  await ensureSignalInitialized();
  stub.__resetSecureStoreStub();
  __resetBiometricStub();
  noBiometrics();
});

describe("app registration + sign-in (server E2E, step 7)", () => {
  it(
    "PIN + fingerprint and PIN-only registrations both chat 1:1 and in a group",
    async () => {
      strongBiometrics();
      const bioPhone = newPhone();
      // Round 5: the PIN is required for everyone — no PIN, no account (nothing reaches the server).
      await expect(register(bioPhone)).rejects.toMatchObject({ code: "PIN_REQUIRED" });
      const bio = await register(bioPhone, { appPin: `pin-${crypto.randomUUID().slice(0, 8)}!!`, enableBiometric: true });
      expect(await bioPhone.deps.kekManager.getLockMode()).toBe("pin_biometric");
      const bioStack = await asStack(bioPhone, "bio", bio.username);

      stub.__resetSecureStoreStub();
      noBiometrics();
      const pinPhone = newPhone();
      const pin = await register(pinPhone, { appPin: `pin-${crypto.randomUUID().slice(0, 8)}!!` });
      expect(await pinPhone.deps.kekManager.getLockMode()).toBe("pin");
      const pinStack = await asStack(pinPhone, "pin", pin.username);

      const carol = await createClientStack("carol");
      await befriend(bioStack, pinStack, carol);

      const t1 = `bio→pin ${crypto.randomUUID()}`;
      await sendDirect(bioStack, pinStack, t1);
      await pumpAll([bioStack, pinStack]);
      expect(incoming(pinStack)).toContain(t1);
      const t2 = `pin→bio ${crypto.randomUUID()}`;
      await sendDirect(pinStack, bioStack, t2);
      await pumpAll([bioStack, pinStack]);
      expect(incoming(bioStack)).toContain(t2);

      const group = await bioStack.groupsApi.create({ memberUserIds: [pinStack.userId, carol.userId] });
      await bioStack.groupSyncService.syncGroup(group.id, group);
      await pinStack.syncService.syncGroups();
      await carol.syncService.syncGroups();
      const all = [bioStack, pinStack, carol];
      await pumpAll(all);
      const g1 = `group from bio ${crypto.randomUUID()}`;
      await bioStack.syncService.sendGroupOutgoing(group.id, g1);
      await pumpAll(all);
      expect(pinStack.groupTexts(group.id)).toContain(g1);
      expect(carol.groupTexts(group.id)).toContain(g1);
      const g2 = `group from pin ${crypto.randomUUID()}`;
      await pinStack.syncService.sendGroupOutgoing(group.id, g2);
      await pumpAll(all);
      expect(bioStack.groupTexts(group.id)).toContain(g2);
      expect(carol.groupTexts(group.id)).toContain(g2);
    },
    T,
  );

  it(
    "a taken username is retried with the same recovery code; that code owns the new account",
    async () => {
      const first = newPhone();
      const owner = await register(first, { appPin: `pin-${crypto.randomUUID().slice(0, 8)}!!` });

      stub.__resetSecureStoreStub();
      const second = newPhone();
      const entropy = generateRecoveryEntropy();
      const pinCode = `pin-${crypto.randomUUID().slice(0, 8)}!!`;
      const err = await register(second, { appPin: pinCode, username: owner.username, entropy }).catch((e) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).status).toBe(409);
      // Nothing was saved for the failed name; the same phone + same code can try another.
      expect(await second.deps.ownIdentityStore.get()).toBeNull();

      const retry = await register(second, { appPin: pinCode, username: uniqueUsername("free"), entropy });
      const own = (await second.deps.ownIdentityStore.get())!;
      const mik = await deriveMik(entropy);
      expect(own.mikPublic).toEqual(mik.publicKey);
      const chain = await fetchVerifiedChain(second.deps.accountsApi, retry.auth.userId, mik.publicKey);
      const state = deriveDeviceListState(chain, { now: Date.now, pinnedMik: mik.publicKey });
      expect(state).toMatchObject({ ok: true, version: 1 });
      if (state.ok) expect(state.active.map((d) => d.deviceId)).toEqual([retry.auth.deviceId]);
      expect(retry.auth.userId).not.toBe(owner.auth.userId);
    },
    T,
  );

  it(
    "sign in on this phone after the session is gone; a phone removed with the recovery code is refused",
    async () => {
      const home = newPhone();
      const appPin = `pin-${crypto.randomUUID().slice(0, 8)}!!`;
      const reg = await register(home, { appPin });
      const homeDevices = new DevicesApi(home.client);

      // App locked / restarted with the session gone: DB closed, KEK forgotten, tokens dead.
      const lockApp = async () => {
        await home.phone.db.close();
        home.deps.kekManager.clearCachedPassphrase();
      };
      await lockApp();
      await home.deps.authStore.setTokens({ ...reg.auth, accessToken: "x.y.z", refreshToken: "none" });
      const wrongPin = await signInOnThisPhone({ ...home.deps, appPin: `${appPin}-wrong` }).catch((e) => e);
      expect(wrongPin).toBeInstanceOf(Error);
      expect((wrongPin as { code?: string }).code).toMatch(/PIN_INVALID|AUTH_FAILED/);
      expect(home.phone.db.isOpen()).toBe(false);
      const again = await signInOnThisPhone({ ...home.deps, appPin });
      expect(again.deviceId).toBe(reg.auth.deviceId);
      expect(again.userId).toBe(reg.auth.userId);
      expect((await homeDevices.listMyDevices()).map((d) => d.deviceId)).toContain(reg.auth.deviceId);

      // A second phone joins; then the recovery code removes the first one.
      // (The SecureStore stub is process-wide, so the second phone's DB key stays out of it: the
      // home phone's PIN-wrapped KEK must survive for the sign-in below.)
      const other = newPhone();
      await other.phone.db.open(`other-db-${crypto.randomUUID()}`);
      const own = (await home.deps.ownIdentityStore.get())!;
      const linked = await linkTestIdentity(
        { engine: other.deps.crypto, ...other.deps },
        { recoveryEntropy: reg.recoveryEntropy, own, hardwareKeys: home.deps.hardwareKeys, username: reg.username, accountsApi: home.deps.accountsApi },
      );
      await other.deps.authStore.setTokens(linked.auth);
      const chain = await fetchVerifiedChain(other.deps.accountsApi, reg.auth.userId, own.mikPublic);
      const revoke = await withMik(reg.recoveryEntropy, "", (mik) =>
        mikRevokeDevice({ mik, prev: chain[chain.length - 1]!, deviceId: reg.auth.deviceId, issuedAt: Date.now() }),
      );
      await other.deps.accountsApi.submitDeviceList(reg.auth.userId, { signedDeviceListBase64: bytesToBase64(revoke.wire), addedDevices: [] });

      await lockApp();
      const refused = await signInOnThisPhone({ ...home.deps, appPin }).catch((e) => e);
      expect(refused).toMatchObject({ code: "DEVICE_NOT_ACCEPTED" });
      // The remaining phone keeps working.
      expect(await status(new DevicesApi(other.client).listMyDevices())).toBe(200);
    },
    T,
  );

  it(
    "a dead refresh token is healed by a challenge re-login while unlocked, never while locked",
    async () => {
      const p = newPhone();
      const reg = await register(p, { appPin: `pin-${crypto.randomUUID().slice(0, 8)}!!` });
      let unlocked = true;
      p.client.setReauthenticator(createChallengeReauthenticator({ ...p.deps, isUnlocked: () => unlocked }));
      const devices = new DevicesApi(p.client);

      await p.deps.authStore.setTokens({ ...reg.auth, accessToken: "dead.access.token", refreshToken: `dead-${crypto.randomUUID()}` });
      expect(await status(devices.listMyDevices())).toBe(200);
      const healed = (await p.deps.authStore.getAccessToken())!;
      expect(healed).not.toBe("dead.access.token");
      expect(await p.deps.authStore.getDeviceId()).toBe(reg.auth.deviceId);

      unlocked = false;
      await p.deps.authStore.setTokens({ ...reg.auth, accessToken: "dead.access.token", refreshToken: `dead-${crypto.randomUUID()}` });
      expect(await status(devices.listMyDevices())).toBe(401);
      expect(await p.deps.authStore.getRefreshToken()).toBeNull();
    },
    T,
  );
});

describe("step 11 username whitelist: client rule == server rule (server E2E)", () => {
  it(
    "the server's availability check and createAccount agree with lib/auth/username.ts",
    async () => {
      const p = newPhone();
      const fresh = uniqueUsername("wl").slice(0, 20);
      const samples = [fresh, `  ${fresh.toUpperCase()} `, "ab", `1${fresh}`, `_${fresh}`, `${fresh}-x`, `${fresh} x`, `${fresh}.x`, `а${fresh}`, "a" + "b".repeat(32), `${fresh}é`];
      for (const raw of samples) {
        const r = await p.deps.accountsApi.usernameAvailable(raw);
        const clientValid = isValidUsername(normalizeUsername(raw));
        expect({ raw, invalid: r.reason === "invalid" }).toEqual({ raw, invalid: !clientValid });
      }
      // createAccount with a name the client rejects -> 400 -> the app's message states the rule.
      const err = await register(p, { appPin: "e2e-pin-1234", username: `${fresh}-bad` }).catch((e) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).status).toBe(400);
      expect(registrationErrorMessage(err)).toContain(USERNAME_RULE_MESSAGE);
      // A mixed-case name the rule allows registers under its normalized form.
      const ok = await register(newPhone(), { appPin: "e2e-pin-1234", username: `  ${fresh.toUpperCase()} ` });
      expect(ok.auth.userId).toBeTruthy();
      expect((await p.deps.accountsApi.usernameAvailable(fresh)).reason).toBe("taken");
    },
    T,
  );
});

describe("registration without global crypto.randomUUID (Hermes)", () => {
  let restore: (() => void) | undefined;
  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  it(
    "registerUser creates the account on the real API with UUIDv4 device and account ids",
    async () => {
      noBiometrics();
      const p = newPhone();
      restore = hideGlobalRandomUUID();
      expect(typeof (globalThis.crypto as { randomUUID?: unknown }).randomUUID).toBe("undefined");
      const r = await register(p, { appPin: `pin-${uniqueUsername("k")}!!` });
      expect(r.auth.deviceId).toMatch(UUID_V4);
      const own = (await p.phone.stores.ownIdentityStore.get())!;
      expect(own.accountId).toMatch(UUID_V4);
      expect(own.deviceId).toBe(r.auth.deviceId);
    },
    T,
  );
});
