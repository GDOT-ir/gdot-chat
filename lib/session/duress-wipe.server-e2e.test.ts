/**
 * Phase 2 round 4 end to end against the real API: the duress PIN on a linked phone. Typing it
 * on the lock screen erases everything (DB, key envelope, duress record, lockout, hardware keys,
 * media, tokens) through the same silent wipe as the attempt limit, signs the phone's own removal
 * first, and leaves the account and the other phone working — 1:1 and group: the contact is
 * alerted, group members rotate sender keys, the wiped phone reads nothing new. Storage is
 * inspected afterwards. Real libsignal and KekManager (fast stand-in KDF), simulated secure
 * hardware; every test makes its own accounts.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import * as SecureStore from "expo-secure-store";
import { __resetBiometricStub, __setBiometricStub, SecurityLevel } from "expo-local-authentication";

import { ApiClient, ApiError } from "@/lib/api/api-client";
import { AccountsApi } from "@/lib/api/accounts-api";
import { AuthApi } from "@/lib/api/auth-api";
import { registerUser } from "@/lib/auth/registration";
import { ensureConversation } from "@/lib/auth/start-conversation";
import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import { LibSignalAdapter } from "@/lib/crypto/libsignal-adapter";
import { resetPinKdfStateForTests, setPinKdfCalibrationClockForTests } from "@/lib/crypto/pin-kek";
import { KekManager, type SilentWipeReason } from "@/lib/db/kek-manager";
import { signSelfRemoval } from "@/lib/identity/account-recovery";
import { HardwareKeys } from "@/lib/identity/hardware-keys";
import { HardwareWrappedCryptoKeyStore, IdentityKeyProtector } from "@/lib/identity/identity-key-protector";
import { generateRecoveryEntropy } from "@/lib/identity/recovery-code";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { createNativeVaultFileAccess } from "@/lib/media/chunk-file.web";
import { MediaPlaybackVault } from "@/lib/media/media-playback-vault";
import { forgetRemovalIdentity, rememberRemovalIdentity, resolveRemovalIdentity, wipeAfterFailedPins } from "@/lib/session/attempt-wipe";
import type { DestructiveSignOutResult } from "@/lib/session/destructive-sign-out";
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
  __keys(): string[];
};
const pin = () => String(10_000_000 + Math.floor(Math.random() * 89_999_999));

function newPhone() {
  const phone = createMemoryPhone();
  const authStore = new MemoryAuthStore();
  const native = new MemoryNativeKeyBackend("STRONGBOX");
  const hardwareKeys = new HardwareKeys({ native, software: new SoftwareKeyBackend(new MemorySecretStorage()) });
  const cryptoKeyStore = new HardwareWrappedCryptoKeyStore(phone.stores.cryptoKeyStore, new IdentityKeyProtector(hardwareKeys));
  const client = new ApiClient(authStore);
  return {
    phone,
    native,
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

describe("duress PIN wipe (server E2E)", () => {
  it(
    "the duress PIN erases the linked phone completely, signs its removal first; the account and the other phone keep working",
    async () => {
      const home = newPhone();
      const username = uniqueUsername("dur");
      const recoveryEntropy = generateRecoveryEntropy();
      const auth = await registerUser({ ...home.deps, username, recoveryEntropy: recoveryEntropy.slice(), passphrase: "", deviceName: "home", appPin: pin() });
      const homeOwn = (await home.deps.ownIdentityStore.get())!;

      // Second phone: its own SecureStore, app PIN, duress PIN, DB with data and media files.
      const other = newPhone();
      freshSecureStore();
      const kek = new KekManager({ hardwareKeys: other.deps.hardwareKeys, clock: () => 1_000 });
      const appPin = pin();
      const duressPin = pin();
      await kek.createKek(appPin);
      await other.phone.db.open(await kek.getPassphraseForDb());
      const linked = await linkTestIdentity(
        { engine: other.deps.crypto, ...other.deps },
        { recoveryEntropy, own: homeOwn, hardwareKeys: home.deps.hardwareKeys, username, accountsApi: home.deps.accountsApi },
      );
      await other.deps.authStore.setTokens(linked.auth);
      await other.phone.stores.messageStore.insert({ id: crypto.randomUUID(), conversationId: "c1", direction: "incoming", plaintext: `secret-${crypto.randomUUID()}`, createdAt: Date.now() } as never);
      const files = createNativeVaultFileAccess();
      const vault = new MediaPlaybackVault({ files, native: { registerSession: () => undefined, unregisterSession: () => undefined, clearAll: () => undefined } });
      await files.writeFileBytes(files.durableUri(`att-${crypto.randomUUID()}`), new Uint8Array([1, 2, 3]));
      await rememberRemovalIdentity(linked.own); // AppLockProvider does this after unlock
      await kek.setDuressPin(appPin, duressPin);

      // Locked: DB closed, key dropped from memory.
      kek.clearCachedPassphrase();
      await other.phone.db.close();
      const reasons: SilentWipeReason[] = [];
      const results: DestructiveSignOutResult[] = [];
      kek.setAttemptLimitHandler(async (reason) => {
        reasons.push(reason);
        results.push(
          await wipeAfterFailedPins({
            authApi: other.deps.authApi,
            signSelfRemoval: async () => {
              const own = await resolveRemovalIdentity({ isDbOpen: () => other.phone.db.isOpen(), ownIdentityStore: other.deps.ownIdentityStore });
              return signSelfRemoval({ own: own!, accountsApi: other.deps.accountsApi, hardwareKeys: other.deps.hardwareKeys, deviceListStore: other.deps.deviceListStore });
            },
            authStore: {
              getRefreshToken: () => other.deps.authStore.getRefreshToken(),
              clear: async () => {
                await other.deps.authStore.clear();
                await forgetRemovalIdentity();
              },
            },
            pendingRevokes: new MemoryPendingRevokeStore(),
            stopSync: async () => undefined,
            db: other.phone.db,
            kekManager: kek,
            hardwareKeys: other.deps.hardwareKeys,
            wipeMedia: () => vault.wipeAll(),
            resetStores: async () => undefined,
            resetMemory: () => kek.clearCachedPassphrase(),
          }),
        );
      });

      await expect(kek.getPassphraseForDb({ pin: duressPin })).rejects.toMatchObject({ code: "SILENT_WIPE" });
      expect(reasons).toEqual(["duress"]);
      expect(results[0]).toMatchObject({ selfRemoval: "signed", server: "revoked", failures: [] });

      // Storage after the wipe: no DB, no key wraps, no duress record, no media, no tokens, no hardware keys.
      expect(other.phone.db.fileExists).toBe(false);
      expect(other.phone.db.isEmpty()).toBe(true);
      expect(stub.__keys().filter((k) => k.startsWith("gdot."))).toEqual([]);
      expect(other.native.aliases).toEqual([]);
      expect(await files.listDurableFiles()).toEqual([]);
      expect(await other.deps.authStore.getRefreshToken()).toBeNull();
      expect(await kek.getLockMode()).toBe("none");

      // Server: signed self-removal by the wiped phone; its tokens are dead; home works.
      const chain = await fetchVerifiedChain(home.deps.accountsApi, auth.userId, homeOwn.mikPublic);
      expect(chain[chain.length - 1]!.signer).toEqual({ kind: "DSK", deviceId: linked.own.deviceId });
      expect(chain[chain.length - 1]!.list.devices.map((d) => d.deviceId)).toEqual([auth.deviceId]);
      const ghost = new MemoryAuthStore();
      await ghost.setTokens(linked.auth);
      expect(await status(new AccountsApi(new ApiClient(ghost)).getDeviceLists(auth.userId, 1))).toBe(401);
      expect(await status(home.deps.accountsApi.getDeviceLists(auth.userId, 1))).toBe(200);
    },
    T,
  );

  it(
    "1:1 and group parity: after a duress wipe of the tablet the contact is alerted, group keys rotate, messaging continues without it",
    async () => {
      const directTexts = (st: ClientStack) => [...st.messageStore.messages.values()].filter((m) => m.direction === "incoming").map((m) => m.plaintext);
      const ownKeyId = async (st: ClientStack, groupId: string) => (await st.senderKeyStore.getOwn(groupId, st.userId, st.deviceId))?.keyId ?? null;
      const alice = await createClientStack("dualice");
      const bob = await createClientStack("dubob");
      const tablet = await createClientStack("dutab", { linkFrom: alice });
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

      freshSecureStore();
      const localKeys = new HardwareKeys({ native: new MemoryNativeKeyBackend("STRONGBOX"), software: new SoftwareKeyBackend(new MemorySecretStorage()) });
      const kek = new KekManager({ hardwareKeys: localKeys, clock: () => 5_000 });
      const appPin = pin();
      const duressPin = pin();
      await kek.createKek(appPin);
      await kek.setDuressPin(appPin, duressPin);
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
      await expect(kek.getPassphraseForDb({ pin: duressPin })).rejects.toMatchObject({ code: "SILENT_WIPE" });
      expect(results[0]).toMatchObject({ selfRemoval: "signed", server: "revoked" });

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
