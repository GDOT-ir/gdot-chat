/**
 * Phase 2 round 3 end to end against the real API: a linked phone that gets N wrong app PINs while
 * locked wipes itself — the DB key first, then a DSK-signed self-removal (from the identity
 * remembered while unlocked, since the DB is closed), then every local step. Its tokens die, the
 * other phone sees it gone from the signed list and keeps working. Offline variant: everything
 * local is still wiped, the token is queued, and the recovery code removes the device later.
 * Real libsignal, real KekManager (fast stand-in KDF, injected monotonic clock), simulated secure
 * hardware; every test makes its own accounts.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import * as SecureStore from "expo-secure-store";
import { __resetBiometricStub, __setBiometricStub, SecurityLevel } from "expo-local-authentication";

import { ApiClient, ApiError } from "@/lib/api/api-client";
import { AccountsApi } from "@/lib/api/accounts-api";
import { AuthApi } from "@/lib/api/auth-api";
import { registerUser } from "@/lib/auth/registration";
import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import { LibSignalAdapter } from "@/lib/crypto/libsignal-adapter";
import { resetPinKdfStateForTests, setPinKdfCalibrationClockForTests } from "@/lib/crypto/pin-kek";
import { lockoutDelayForFailures, type LockoutTime } from "@/lib/crypto/pin-lockout";
import { KekManager } from "@/lib/db/kek-manager";
import { signSelfRemoval } from "@/lib/identity/account-recovery";
import { HardwareKeys } from "@/lib/identity/hardware-keys";
import { HardwareWrappedCryptoKeyStore, IdentityKeyProtector } from "@/lib/identity/identity-key-protector";
import { generateRecoveryEntropy } from "@/lib/identity/recovery-code";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import {
  forgetRemovalIdentity,
  loadRemovalIdentity,
  rememberRemovalIdentity,
  resolveRemovalIdentity,
  wipeAfterFailedPins,
} from "@/lib/session/attempt-wipe";
import type { DestructiveSignOutResult } from "@/lib/session/destructive-sign-out";
import { ensureConversation } from "@/lib/auth/start-conversation";
import { MemoryAuthStore } from "@/lib/session/memory-auth-store";
import { MemoryPendingRevokeStore } from "@/lib/session/pending-revoke-store";
import { useFastPinKdf, useRealPinKdf } from "@/lib/test/fast-pin-kdf";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";
import { fetchVerifiedChain, linkTestIdentity, TEST_LOGIN_ORIGIN } from "@/lib/test/identity-fixtures";
import { createMemoryPhone } from "@/lib/test/memory-phone";
import { createClientStack, pumpAll, uniqueUsername, type ClientStack } from "@/lib/test/server-e2e/client-stack";

const T = 180_000;
const stub = SecureStore as typeof SecureStore & {
  __resetSecureStoreStub(): void;
  __setCanUseBiometricAuthentication(v: boolean): void;
};
const pin = () => String(10_000_000 + Math.floor(Math.random() * 89_999_999));

function newPhone() {
  const phone = createMemoryPhone();
  const authStore = new MemoryAuthStore();
  const hardwareKeys = new HardwareKeys({ native: new MemoryNativeKeyBackend("STRONGBOX"), software: new SoftwareKeyBackend(new MemorySecretStorage()) });
  const cryptoKeyStore = new HardwareWrappedCryptoKeyStore(phone.stores.cryptoKeyStore, new IdentityKeyProtector(hardwareKeys));
  const client = new ApiClient(authStore);
  return {
    phone,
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

async function status(p: Promise<unknown>): Promise<number> {
  try {
    await p;
    return 200;
  } catch (e) {
    if (e instanceof ApiError) return e.status;
    throw e;
  }
}

function freshSecureStore() {
  stub.__resetSecureStoreStub();
  stub.__setCanUseBiometricAuthentication(false);
  __setBiometricStub({ enrolled: false, level: SecurityLevel.NONE });
}

/** Home phone registered + a second phone linked to it, which then gets its own app PIN and is locked. */
async function setup(limit: 5 | 10 | 20) {
  const home = newPhone();
  const username = uniqueUsername("wipe");
  const recoveryEntropy = generateRecoveryEntropy();
  const auth = await registerUser({ ...home.deps, username, recoveryEntropy: recoveryEntropy.slice(), passphrase: "", deviceName: "home", appPin: pin() });
  const other = newPhone();
  await other.phone.db.open(`other-db-${crypto.randomUUID()}`);
  const homeOwn = (await home.deps.ownIdentityStore.get())!;
  const linked = await linkTestIdentity(
    { engine: other.deps.crypto, ...other.deps },
    { recoveryEntropy, own: homeOwn, hardwareKeys: home.deps.hardwareKeys, username, accountsApi: home.deps.accountsApi },
  );
  await other.deps.authStore.setTokens(linked.auth);

  freshSecureStore(); // the second phone's own SecureStore from here on
  const clock: { t: LockoutTime } = { t: { mono: 5_000_000 + Math.floor(Math.random() * 1e6), bootId: `boot-${crypto.randomUUID()}` } };
  const kek = new KekManager({ hardwareKeys: other.deps.hardwareKeys, clock: () => clock.t });
  const otherPin = pin();
  await kek.createKek(otherPin);
  await kek.setPinAttemptLimit(limit);
  await rememberRemovalIdentity(linked.own); // what AppLockProvider does once the DB is open
  kek.clearCachedPassphrase(); // locked; the DB is closed from here on
  return { home, other, auth, recoveryEntropy, homeOwn, linked, kek, otherPin, clock };
}

/** The handler AuthProvider wires (wipeAppAfterFailedPins), over this phone's real services. */
function wireWipe(p: Phone, kek: KekManager, net?: { offline: true }) {
  const wiped: string[] = [];
  const pendingRevokes = new MemoryPendingRevokeStore();
  const results: DestructiveSignOutResult[] = [];
  const offline = () => Promise.reject(new TypeError("Network request failed"));
  kek.setAttemptLimitHandler(async () => {
    results.push(
      await wipeAfterFailedPins({
        authApi: net?.offline ? { logout: offline } : p.deps.authApi,
        signSelfRemoval: async () => {
          if (net?.offline) return offline();
          const own = await resolveRemovalIdentity({ isDbOpen: () => false, ownIdentityStore: p.deps.ownIdentityStore });
          if (!own) return "no-identity";
          return signSelfRemoval({ own, accountsApi: p.deps.accountsApi, hardwareKeys: p.deps.hardwareKeys, deviceListStore: p.deps.deviceListStore });
        },
        authStore: {
          getRefreshToken: () => p.deps.authStore.getRefreshToken(),
          clear: async () => {
            await p.deps.authStore.clear();
            await forgetRemovalIdentity();
          },
        },
        pendingRevokes,
        stopSync: async () => void wiped.push("stop-sync"),
        db: { deleteDatabase: async () => void wiped.push("delete-database") },
        kekManager: kek,
        hardwareKeys: p.deps.hardwareKeys,
        wipeMedia: async () => void wiped.push("wipe-media"),
        resetStores: async () => void wiped.push("reset-stores"),
      }),
    );
  });
  return { wiped, results, pendingRevokes };
}

async function wrongPinsUntilWipe(kek: KekManager, clock: { t: LockoutTime }, limit: number) {
  for (let i = 1; i < limit; i++) {
    const e = await kek.getPassphraseForDb({ pin: pin() + "x" }).catch((x) => x);
    expect(e).toMatchObject({ code: lockoutDelayForFailures(i) > 0 ? "LOCKOUT" : "AUTH_FAILED" });
    clock.t = { ...clock.t, mono: clock.t.mono + lockoutDelayForFailures(i) };
  }
  expect(await kek.getPinAttemptStatus()).toMatchObject({ attemptsLeft: 1 });
  await expect(kek.getPassphraseForDb({ pin: pin() + "x" })).rejects.toMatchObject({ code: "ATTEMPTS_EXHAUSTED" });
}

beforeEach(async () => {
  await ensureSignalInitialized();
  __resetBiometricStub();
  freshSecureStore();
  setPinKdfCalibrationClockForTests(() => 0);
  useFastPinKdf();
});
afterEach(() => {
  useRealPinKdf();
  resetPinKdfStateForTests();
});

describe("wipe after too many wrong PINs (server E2E)", () => {
  it(
    "online: the Nth wrong PIN wipes the phone and signs its own removal; its tokens die; the other phone keeps working",
    async () => {
      const s = await setup(5);
      const { wiped, results } = wireWipe(s.other, s.kek);
      await wrongPinsUntilWipe(s.kek, s.clock, 5);

      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ selfRemoval: "signed", server: "revoked" });
      expect(wiped).toEqual(expect.arrayContaining(["stop-sync", "delete-database", "wipe-media", "reset-stores"]));
      expect(await s.kek.hasKek()).toBe(false);
      await expect(s.kek.getPassphraseForDb({ pin: s.otherPin })).rejects.toMatchObject({ code: "KEK_MISSING" });
      expect(await loadRemovalIdentity()).toBeNull();
      expect(await s.other.deps.authStore.getRefreshToken()).toBeNull();

      const chain = await fetchVerifiedChain(s.home.deps.accountsApi, s.auth.userId, s.homeOwn.mikPublic);
      const last = chain[chain.length - 1]!;
      expect(last.signer).toEqual({ kind: "DSK", deviceId: s.linked.own.deviceId });
      expect(last.list.devices.map((d) => d.deviceId)).toEqual([s.auth.deviceId]);
      expect(await status(s.home.deps.accountsApi.getDeviceLists(s.auth.userId, 1))).toBe(200);
      // The wiped phone's old access token was revoked with the signed removal.
      const ghostStore = new MemoryAuthStore();
      await ghostStore.setTokens(s.linked.auth);
      expect(await status(new AccountsApi(new ApiClient(ghostStore)).getDeviceLists(s.auth.userId, 1))).toBe(401);
    },
    T,
  );

  it(
    "offline: every local step still runs and the token is queued; the recovery code removes the device later",
    async () => {
      const s = await setup(10);
      const { wiped, results, pendingRevokes } = wireWipe(s.other, s.kek, { offline: true });
      await wrongPinsUntilWipe(s.kek, s.clock, 10);

      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ selfRemoval: "error", server: "queued" });
      expect(await pendingRevokes.list()).toHaveLength(1);
      expect(wiped).toEqual(expect.arrayContaining(["stop-sync", "delete-database", "wipe-media", "reset-stores"]));
      expect(await s.kek.hasKek()).toBe(false);

      // The server never heard: the device is still listed until removed from the other phone.
      const ghostStore = new MemoryAuthStore();
      await ghostStore.setTokens(s.linked.auth);
      const ghost = new AccountsApi(new ApiClient(ghostStore));
      expect(await status(ghost.getDeviceLists(s.auth.userId, 1))).toBe(200);
      const { revokeDeviceWithMik } = await import("@/lib/identity/device-linking");
      await revokeDeviceWithMik(
        { accountsApi: s.home.deps.accountsApi, own: s.homeOwn, hardwareKeys: s.home.deps.hardwareKeys, ownIdentityStore: s.home.deps.ownIdentityStore, deviceListStore: s.home.deps.deviceListStore, submit: s.home.deps.accountsApi },
        s.linked.own.deviceId,
        { entropy: s.recoveryEntropy.slice() },
      );
      expect(await status(ghost.getDeviceLists(s.auth.userId, 1))).toBe(401);
      expect(await status(s.home.deps.accountsApi.getDeviceLists(s.auth.userId, 1))).toBe(200);
    },
    T,
  );
});

describe("attempt-limit wipe: 1:1 and group parity (server E2E)", () => {
  const directTexts = (st: ClientStack) => [...st.messageStore.messages.values()].filter((m) => m.direction === "incoming").map((m) => m.plaintext);
  const ownKeyId = async (st: ClientStack, groupId: string) => (await st.senderKeyStore.getOwn(groupId, st.userId, st.deviceId))?.keyId ?? null;

  it(
    "a wiped tablet leaves its signed list: the contact is alerted, group members rotate sender keys, and the tablet reads nothing new",
    async () => {
      const alice = await createClientStack("awalice");
      const bob = await createClientStack("awbob");
      const tablet = await createClientStack("awtab", { linkFrom: alice });
      const group = await bob.groupsApi.create({ memberUserIds: [alice.userId] });
      await bob.groupSyncService.syncGroup(group.id, group);
      for (const m of [alice, tablet]) await m.syncService.syncGroups();
      for (const m of [alice, tablet]) {
        await ensureConversation({ conversationStore: m.conversationStore, peerUserId: bob.userId, peerUsername: bob.username, peerDeviceId: bob.deviceId });
      }
      await bob.syncService.sendGroupOutgoing(group.id, `g0-${crypto.randomUUID()}`);
      await pumpAll([alice, bob, tablet]);
      const bobKeyBefore = await ownKeyId(bob, group.id);
      expect(bobKeyBefore).not.toBeNull();

      // The tablet gets its own app PIN (limit 5), is locked, and then 5 wrong PINs are entered.
      freshSecureStore();
      const clock: { t: LockoutTime } = { t: { mono: 9_000_000, bootId: `boot-${crypto.randomUUID()}` } };
      const localKeys = new HardwareKeys({ native: new MemoryNativeKeyBackend("STRONGBOX"), software: new SoftwareKeyBackend(new MemorySecretStorage()) });
      const kek = new KekManager({ hardwareKeys: localKeys, clock: () => clock.t });
      await kek.createKek(pin());
      await kek.setPinAttemptLimit(5);
      await rememberRemovalIdentity((await tablet.stores.ownIdentityStore.get())!);
      kek.clearCachedPassphrase();
      const results: DestructiveSignOutResult[] = [];
      kek.setAttemptLimitHandler(async () => {
        results.push(
          await wipeAfterFailedPins({
            authApi: tablet.authApi,
            signSelfRemoval: async () => {
              const own = await resolveRemovalIdentity({ isDbOpen: () => false, ownIdentityStore: tablet.stores.ownIdentityStore });
              return signSelfRemoval({ own: own!, accountsApi: tablet.accountsApi, hardwareKeys: tablet.signingKeys!, deviceListStore: tablet.stores.deviceListStore });
            },
            authStore: { getRefreshToken: () => tablet.authStore.getRefreshToken(), clear: async () => void (await forgetRemovalIdentity()) },
            pendingRevokes: new MemoryPendingRevokeStore(),
            stopSync: async () => undefined,
            db: { deleteDatabase: async () => undefined },
            kekManager: kek,
            wipeMedia: async () => undefined,
            resetStores: async () => undefined,
          }),
        );
      });
      await wrongPinsUntilWipe(kek, clock, 5);
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ selfRemoval: "signed", server: "revoked" });

      expect(await alice.verifiedDeviceIds(alice.userId)).toEqual([alice.deviceId]);
      expect(await bob.verifiedDeviceIds(alice.userId)).toEqual([alice.deviceId]);
      await bob.peerDirectory.settled();
      await alice.peerDirectory.settled();
      const after1 = `after-1to1-${crypto.randomUUID()}`;
      const afterG = `after-group-${crypto.randomUUID()}`;
      const conv = await ensureConversation({ conversationStore: bob.conversationStore, peerUserId: alice.userId, peerUsername: alice.username, peerDeviceId: alice.deviceId });
      await bob.syncService.sendOutgoing(conv.id, after1);
      await bob.syncService.sendGroupOutgoing(group.id, afterG);
      await pumpAll([alice, bob]);
      expect(directTexts(alice)).toContain(after1);
      expect(alice.groupTexts(group.id)).toContain(afterG);

      expect(await status(tablet.accountsApi.getDeviceLists(alice.userId, 1))).toBe(401);
      await tablet.syncService.pullPending().catch(() => undefined);
      expect(directTexts(tablet)).not.toContain(after1);
      expect(tablet.groupTexts(group.id)).not.toContain(afterG);
      expect(await ownKeyId(bob, group.id)).not.toBe(bobKeyBefore);
      expect(bob.identityAlerts.list("contact_device_removed").some((a) => a.userId === alice.userId)).toBe(true);
    },
    T,
  );
});
