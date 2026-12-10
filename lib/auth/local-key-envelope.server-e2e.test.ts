/**
 * Phase 2 round 2 (server E2E, real API): the SQLCipher key is sealed by this phone's hardware key
 * and the app PIN (D3 envelope). A registered phone chats 1:1 and in a group, locks, unlocks with
 * the PIN, restarts, unlocks with the fingerprint shortcut (a copy of P, never K) and still reads
 * its history; the same SecureStore bytes on another phone's hardware cannot unlock, even with
 * the right PIN. Fresh accounts, phones and hardware stubs per test.
 * Run with: npm run test:server-e2e
 */
import { beforeEach, describe, expect, it } from "vitest";

import * as SecureStore from "expo-secure-store";
import { __resetBiometricStub, __setBiometricStub, SecurityLevel } from "expo-local-authentication";

import { AccountsApi } from "@/lib/api/accounts-api";
import { ApiClient } from "@/lib/api/api-client";
import { AuthApi } from "@/lib/api/auth-api";
import { registerUser } from "@/lib/auth/registration";
import { ensureConversation } from "@/lib/auth/start-conversation";
import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import { LibSignalAdapter } from "@/lib/crypto/libsignal-adapter";
import { resetPinKdfStateForTests, setPinKdfCalibrationClockForTests } from "@/lib/crypto/pin-kek";
import {
  SECURE_STORE_KEK_BIO_FORMAT_KEY,
  SECURE_STORE_KEK_KEY,
  SECURE_STORE_KEK_MODE_KEY,
  SECURE_STORE_KEK_PRESENT_KEY,
  SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY,
  SECURE_STORE_PIN_LOCKOUT_KEY,
} from "@/lib/db/constants";
import { KekManager } from "@/lib/db/kek-manager";
import { HardwareKeys } from "@/lib/identity/hardware-keys";
import { HardwareWrappedCryptoKeyStore, IdentityKeyProtector } from "@/lib/identity/identity-key-protector";
import { generateRecoveryEntropy } from "@/lib/identity/recovery-code";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { MemoryAuthStore } from "@/lib/session/memory-auth-store";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";
import { TEST_LOGIN_ORIGIN } from "@/lib/test/identity-fixtures";
import { createMemoryPhone } from "@/lib/test/memory-phone";
import { createClientStack, pumpAll, uniqueUsername, type ClientStack } from "@/lib/test/server-e2e/client-stack";

const T = 240_000;
const stub = SecureStore as typeof SecureStore & {
  __resetSecureStoreStub(): void;
  __setCanUseBiometricAuthentication(v: boolean): void;
};
const KEK_KEYS = [
  SECURE_STORE_KEK_KEY,
  SECURE_STORE_KEK_MODE_KEY,
  SECURE_STORE_KEK_PRESENT_KEY,
  SECURE_STORE_KEK_BIO_FORMAT_KEY,
  SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY,
  SECURE_STORE_PIN_LOCKOUT_KEY,
];
const newHardwareKeys = () =>
  new HardwareKeys({ native: new MemoryNativeKeyBackend("STRONGBOX"), software: new SoftwareKeyBackend(new MemorySecretStorage()) });

async function registeredPinPhone(label: string) {
  const phone = createMemoryPhone();
  const authStore = new MemoryAuthStore();
  const hardwareKeys = newHardwareKeys();
  const cryptoKeyStore = new HardwareWrappedCryptoKeyStore(phone.stores.cryptoKeyStore, new IdentityKeyProtector(hardwareKeys));
  const client = new ApiClient(authStore);
  const kekManager = new KekManager({ hardwareKeys });
  const username = uniqueUsername(label);
  const pin = `pin-${crypto.randomUUID().slice(0, 10)}!`;
  await registerUser({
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
    username,
    recoveryEntropy: generateRecoveryEntropy(),
    deviceName: "envelope e2e phone",
    appPin: pin,
    enableBiometric: true,
  });
  const auth = {
    accessToken: (await authStore.getAccessToken())!,
    refreshToken: (await authStore.getRefreshToken())!,
    accessTokenExpiresAt: (await authStore.getAccessTokenExpiresAt())!,
    userId: (await authStore.getUserId())!,
    deviceId: (await authStore.getDeviceId())!,
  };
  const stack = await createClientStack(label, {
    existing: { stores: phone.stores, authStore, auth, username },
    hardwareKeys,
  });
  return { stack, kekManager, pin, hardwareKeys, phone };
}


const incoming = (s: ClientStack) => [...s.messageStore.messages.values()].filter((m) => m.direction === "incoming").map((m) => m.plaintext);
const outgoing = (s: ClientStack) => [...s.messageStore.messages.values()].filter((m) => m.direction === "outgoing").map((m) => m.plaintext);

beforeEach(async () => {
  await ensureSignalInitialized();
  stub.__resetSecureStoreStub();
  __resetBiometricStub();
  stub.__setCanUseBiometricAuthentication(true);
  __setBiometricStub({ hasHardware: true, enrolled: true, level: SecurityLevel.BIOMETRIC_STRONG });
  resetPinKdfStateForTests();
  // Calibration has its own deterministic unit tests; here the wrap always sees a fast phone.
  setPinKdfCalibrationClockForTests(() => 0);
});

describe("server-e2e: DB key bound to this phone's hardware + the app PIN (round 2)", () => {
  it(
    "register → 1:1 + group → lock → PIN unlock → restart → fingerprint unlock → history readable and chatting works; copied storage fails",
    async () => {
      const { stack: me, kekManager, pin, hardwareKeys, phone } = await registeredPinPhone("env-me");
      expect(await kekManager.getLockMode()).toBe("pin_biometric");
      const passphrase = await kekManager.getPassphraseForDb();

      const friend = await createClientStack("env-friend");
      const third = await createClientStack("env-third");
      const conv = await ensureConversation({ conversationStore: me.conversationStore, peerUserId: friend.userId, peerUsername: friend.username, peerDeviceId: friend.deviceId });
      const back = await ensureConversation({ conversationStore: friend.conversationStore, peerUserId: me.userId, peerUsername: me.username, peerDeviceId: me.deviceId });
      const t1 = `me→friend ${crypto.randomUUID()}`;
      await me.syncService.sendOutgoing(conv.id, t1);
      await pumpAll([me, friend]);
      expect(incoming(friend)).toContain(t1);
      const t2 = `friend→me ${crypto.randomUUID()}`;
      await friend.syncService.sendOutgoing(back.id, t2);
      await pumpAll([me, friend]);
      expect(incoming(me)).toContain(t2);

      const group = await me.groupsApi.create({ memberUserIds: [friend.userId, third.userId] });
      await me.groupSyncService.syncGroup(group.id, group);
      await friend.syncService.syncGroups();
      await third.syncService.syncGroups();
      const all = [me, friend, third];
      await pumpAll(all);
      const g1 = `group ${crypto.randomUUID()}`;
      await me.syncService.sendGroupOutgoing(group.id, g1);
      await pumpAll(all);
      expect(friend.groupTexts(group.id)).toContain(g1);
      expect(third.groupTexts(group.id)).toContain(g1);
      const gIn = `group to me ${crypto.randomUUID()}`;
      await third.syncService.sendGroupOutgoing(group.id, gIn);
      await pumpAll(all);
      expect(me.groupTexts(group.id)).toContain(gIn);

      // Lock, then unlock with the PIN: the database opens with the same key.
      await phone.db.close();
      kekManager.clearCachedPassphrase();
      await expect(kekManager.getPassphraseForDb({ pin: `${pin}?` })).rejects.toMatchObject({ code: "AUTH_FAILED" });
      await phone.db.open(await kekManager.getPassphraseForDb({ pin }));
      expect(phone.db.isOpen()).toBe(true);
      expect(incoming(me)).toContain(t2);

      // "Restart": a new KekManager on the same phone; the fingerprint shortcut opens the database.
      await phone.db.close();
      const restarted = new KekManager({ hardwareKeys });
      const viaFingerprint = await restarted.getPassphraseForDb();
      expect(viaFingerprint).toBe(passphrase);
      await phone.db.open(viaFingerprint);
      expect(outgoing(me)).toContain(t1);
      expect(incoming(me)).toContain(t2);
      expect(me.groupTexts(group.id)).toContain(gIn);

      // Still chatting after the restart, 1:1 and in the group.
      const t3 = `after restart ${crypto.randomUUID()}`;
      await me.syncService.sendOutgoing(conv.id, t3);
      const g2 = `group back ${crypto.randomUUID()}`;
      await third.syncService.sendGroupOutgoing(group.id, g2);
      await pumpAll(all);
      expect(incoming(friend)).toContain(t3);
      expect(me.groupTexts(group.id)).toContain(g2);

      // Copy-the-storage: the same SecureStore bytes on a phone with other hardware keys.
      const copied = new Map<string, string | null>();
      for (const k of KEK_KEYS) copied.set(k, await SecureStore.getItemAsync(k));
      stub.__resetSecureStoreStub();
      stub.__setCanUseBiometricAuthentication(true);
      for (const [k, v] of copied) if (v !== null) await SecureStore.setItemAsync(k, v);
      const thief = new KekManager({ hardwareKeys: newHardwareKeys() });
      await expect(thief.getPassphraseForDb({ pin })).rejects.toMatchObject({ code: "DEVICE_KEY_GONE" });
      await expect(thief.getPassphraseForDb()).rejects.toMatchObject({ code: "DEVICE_KEY_GONE" });
      expect(await new KekManager({ hardwareKeys }).getPassphraseForDb({ pin })).toBe(passphrase);
    },
    T,
  );
});
