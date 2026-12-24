/**
 * Phase 2 rounds 1+2 (server E2E, real API): a PIN registration stores the hardware+PIN envelope
 * with an Argon2id P; a phone that still has a scrypt v2 PIN blob (older build) unlocks with its
 * PIN, is upgraded to the envelope on that unlock (same DB key), and then chats 1:1 and in a
 * group as before. Fresh accounts and phones per test.
 * Run with: npm run test:server-e2e
 */
import { beforeEach, describe, expect, it } from "vitest";

import * as SecureStore from "expo-secure-store";
import { __resetBiometricStub, __setBiometricStub, SecurityLevel } from "expo-local-authentication";

import { AccountsApi } from "@/lib/api/accounts-api";
import { ApiClient } from "@/lib/api/api-client";
import { AuthApi } from "@/lib/api/auth-api";
import { AppAuthError } from "@/lib/auth/app-auth-error";
import { registerUser } from "@/lib/auth/registration";
import { ensureConversation } from "@/lib/auth/start-conversation";
import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import { LibSignalAdapter } from "@/lib/crypto/libsignal-adapter";
import { setPinArgon2DeriveForTests } from "@/lib/crypto/pin-argon2";
import {
  resetPinKdfStateForTests,
  setPinKdfCalibrationClockForTests,
} from "@/lib/crypto/pin-kek";
import { SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY, SECURE_STORE_PIN_WRAPPED_KEK_KEY } from "@/lib/db/constants";
import { parseLocalKeyEnvelope, sealLocalKey, serializeLocalKeyEnvelope } from "@/lib/db/local-key-envelope";
import { hexToBytes } from "@/lib/db/sql-utils";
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
const envelopeRaw = () => SecureStore.getItemAsync(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY);
const legacyRaw = () => SecureStore.getItemAsync(SECURE_STORE_PIN_WRAPPED_KEK_KEY);

async function registeredPinPhone(label: string) {
  const phone = createMemoryPhone();
  const authStore = new MemoryAuthStore();
  const hardwareKeys = new HardwareKeys({
    native: new MemoryNativeKeyBackend("STRONGBOX"),
    software: new SoftwareKeyBackend(new MemorySecretStorage()),
  });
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
    deviceName: "argon2 e2e phone",
    appPin: pin,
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
  return { stack, kekManager, pin, hardwareKeys };
}

const incoming = (s: ClientStack) => [...s.messageStore.messages.values()].filter((m) => m.direction === "incoming").map((m) => m.plaintext);

beforeEach(async () => {
  await ensureSignalInitialized();
  stub.__resetSecureStoreStub();
  __resetBiometricStub();
  stub.__setCanUseBiometricAuthentication(false);
  __setBiometricStub({ enrolled: false, level: SecurityLevel.NONE });
  resetPinKdfStateForTests();
});

// Calibration is timed by the machine's load; it has its own deterministic unit tests
// (pin-kek.test.ts). Here the wrap always sees a fast phone.
beforeEach(() => setPinKdfCalibrationClockForTests(() => 0));

describe("server-e2e: Argon2id app PIN (round 1)", () => {
  it(
    "registration writes the Argon2id envelope; an old scrypt blob unlocks, is upgraded, and the phone chats 1:1 and in a group",
    async () => {
      const { stack: me, kekManager, pin, hardwareKeys } = await registeredPinPhone("argon-me");
      expect(await legacyRaw()).toBeNull();
      expect(parseLocalKeyEnvelope((await envelopeRaw())!).kdf).toEqual({ alg: "argon2id", m: 65536, t: 3, p: 1, dkLen: 32 });
      const passphrase = await kekManager.getPassphraseForDb();

      // The same phone as a scrypt-envelope build left it (native Argon2 unavailable at seal time).
      // Server-e2e runs with Platform.OS === "web", where derivePinArgon2Key falls back to noble
      // instead of throwing NATIVE_ARGON2_UNAVAILABLE, so inject that error for this seal step only.
      setPinArgon2DeriveForTests(async () => {
        throw new AppAuthError("NATIVE_ARGON2_UNAVAILABLE", "simulated native argon2 missing");
      });
      let scryptSealed: Awaited<ReturnType<typeof sealLocalKey>>;
      try {
        scryptSealed = await sealLocalKey(hardwareKeys, hexToBytes(passphrase), pin);
      } finally {
        setPinArgon2DeriveForTests(null);
      }
      resetPinKdfStateForTests();
      setPinKdfCalibrationClockForTests(() => 0);
      await SecureStore.setItemAsync(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY, serializeLocalKeyEnvelope(scryptSealed.envelope));
      expect("alg" in parseLocalKeyEnvelope((await envelopeRaw())!).kdf).toBe(false);
      kekManager.clearCachedPassphrase();

      // App opens: unlock with the PIN → same database passphrase, envelope upgraded to Argon2id.
      expect(await new KekManager({ hardwareKeys }).getPassphraseForDb({ pin })).toBe(passphrase);
      expect(await legacyRaw()).toBeNull();
      expect(parseLocalKeyEnvelope((await envelopeRaw())!).kdf).toMatchObject({ alg: "argon2id" });

      // The phone works as before: 1:1 both ways and a group.
      const friend = await createClientStack("argon-friend");
      const third = await createClientStack("argon-third");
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
      const g2 = `group back ${crypto.randomUUID()}`;
      await third.syncService.sendGroupOutgoing(group.id, g2);
      await pumpAll(all);
      expect(me.groupTexts(group.id)).toContain(g2);

      // A wrong PIN is still refused on the upgraded blob.
      await expect(new KekManager({ hardwareKeys }).getPassphraseForDb({ pin: `${pin}?` })).rejects.toMatchObject({ code: "AUTH_FAILED" });
    },
    T,
  );
});
