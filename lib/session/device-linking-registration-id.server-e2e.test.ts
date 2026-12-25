/**
 * SEC-51 server E2E: two devices of the same account sharing the exact same Signal registrationId
 * must link, activate, and exchange 1:1 and group encrypted messages in both directions with a
 * third user without session confusion; recovery must also succeed when reusing a revoked device's
 * registrationId.
 */
import { afterEach, describe, expect, inject, it } from "vitest";

import * as SecureStore from "expo-secure-store";
import { __resetBiometricStub, __setBiometricStub, SecurityLevel } from "expo-local-authentication";

import { AccountsApi } from "@/lib/api/accounts-api";
import { ApiClient, ApiError } from "@/lib/api/api-client";
import { AuthApi } from "@/lib/api/auth-api";
import { recoverOnThisPhone, registerUser } from "@/lib/auth/registration";
import { ensureConversation } from "@/lib/auth/start-conversation";
import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import { LibSignalAdapter } from "@/lib/crypto/libsignal-adapter";
import { KekManager } from "@/lib/db/kek-manager";
import { HardwareKeys } from "@/lib/identity/hardware-keys";
import { HardwareWrappedCryptoKeyStore, IdentityKeyProtector } from "@/lib/identity/identity-key-protector";
import { generateRecoveryEntropy } from "@/lib/identity/recovery-code";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { MemoryAuthStore } from "@/lib/session/memory-auth-store";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";
import { TEST_LOGIN_ORIGIN } from "@/lib/test/identity-fixtures";
import { createMemoryPhone } from "@/lib/test/memory-phone";
import {
  createClientStack,
  pumpAll,
  setE2eClockOffset,
  uniqueUsername,
  type ClientStack,
} from "@/lib/test/server-e2e/client-stack";
import { withForcedRegistrationId } from "@/lib/test/server-e2e/setup-env";

const T = 180_000;
const H48 = 48 * 3600_000;
const apiUrl = () => inject("apiUrl");

const stub = SecureStore as typeof SecureStore & {
  __resetSecureStoreStub(): void;
  __setCanUseBiometricAuthentication(v: boolean): void;
};

afterEach(async () => {
  await setE2eClockOffset(apiUrl(), 0);
  stub.__resetSecureStoreStub();
  __resetBiometricStub();
});

async function befriend(...stacks: ClientStack[]) {
  for (const a of stacks)
    for (const b of stacks)
      if (a !== b && a.userId !== b.userId)
        await ensureConversation({
          conversationStore: a.conversationStore,
          peerUserId: b.userId,
          peerUsername: b.username,
          peerDeviceId: b.deviceId,
        });
}

async function sendDirect(from: ClientStack, to: ClientStack, text: string) {
  const conv = await ensureConversation({
    conversationStore: from.conversationStore,
    peerUserId: to.userId,
    peerUsername: to.username,
    peerDeviceId: to.deviceId,
  });
  await from.syncService.sendOutgoing(conv.id, text);
}

const incomingTexts = (s: ClientStack) =>
  [...s.messageStore.messages.values()].filter((m) => m.direction === "incoming").map((m) => m.plaintext);

async function groupOf(creator: ClientStack, members: ClientStack[]): Promise<string> {
  const group = await creator.groupsApi.create({ memberUserIds: members.map((m) => m.userId) });
  await creator.groupSyncService.syncGroup(group.id, group);
  for (const m of members) await m.syncService.syncGroups();
  await pumpAll([creator, ...members]);
  return group.id;
}

function newRecoveryPhone() {
  const phone = createMemoryPhone();
  const authStore = new MemoryAuthStore();
  const hardwareKeys = new HardwareKeys({
    native: new MemoryNativeKeyBackend("STRONGBOX"),
    software: new SoftwareKeyBackend(new MemorySecretStorage()),
  });
  const cryptoKeyStore = new HardwareWrappedCryptoKeyStore(
    phone.stores.cryptoKeyStore,
    new IdentityKeyProtector(hardwareKeys),
  );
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

function switchPhone() {
  stub.__resetSecureStoreStub();
  stub.__setCanUseBiometricAuthentication(false);
  __setBiometricStub({ enrolled: false, level: SecurityLevel.NONE });
}

describe("duplicate registrationId across devices (SEC-51, server E2E)", () => {
  it(
    "links a second device with the exact same registrationId and exchanges 1:1 and group messages in both directions",
    async () => {
      const sharedRegId = 4242;
      const alice = await withForcedRegistrationId(sharedRegId, () => createClientStack("sec51a"));
      const carol = await createClientStack("sec51c");
      await befriend(alice, carol);
      const groupId = await groupOf(alice, [carol]);

      const phone = await withForcedRegistrationId(sharedRegId, () =>
        createClientStack("sec51p", { qrLinkFrom: { from: alice, mode: "pending" } }),
      );

      expect(phone.userId).toBe(alice.userId);
      expect((await alice.stores.identityStore.getLocalIdentity())?.registrationId).toBe(sharedRegId);
      expect((await phone.stores.identityStore.getLocalIdentity())?.registrationId).toBe(sharedRegId);

      await setE2eClockOffset(apiUrl(), H48 + 120_000);
      await phone.deviceLinkService.refresh();
      expect(phone.deviceLinkService.store.getState().thisDevice?.state).toBe("ACTIVE");
      expect(await carol.verifiedDeviceIds(alice.userId)).toEqual(
        expect.arrayContaining([alice.deviceId, phone.deviceId]),
      );
      await pumpAll([alice, phone, carol]);

      const cToA = `carol->both 1:1 ${crypto.randomUUID()}`;
      const aToC = `alice->carol 1:1 ${crypto.randomUUID()}`;
      const pToC = `phone->carol 1:1 ${crypto.randomUUID()}`;
      await sendDirect(carol, alice, cToA);
      await sendDirect(alice, carol, aToC);
      await sendDirect(phone, carol, pToC);
      await pumpAll([alice, phone, carol]);

      expect(incomingTexts(alice)).toContain(cToA);
      expect(incomingTexts(phone)).toContain(cToA);
      expect(incomingTexts(carol)).toEqual(expect.arrayContaining([aToC, pToC]));

      const gc = `carol->group ${crypto.randomUUID()}`;
      const ga = `alice->group ${crypto.randomUUID()}`;
      const gp = `phone->group ${crypto.randomUUID()}`;
      await carol.syncService.sendGroupOutgoing(groupId, gc);
      await alice.syncService.sendGroupOutgoing(groupId, ga);
      await phone.syncService.sendGroupOutgoing(groupId, gp);
      await pumpAll([alice, phone, carol]);

      expect(alice.groupTexts(groupId)).toContain(gc);
      expect(phone.groupTexts(groupId)).toContain(gc);
      expect(carol.groupTexts(groupId)).toEqual(expect.arrayContaining([ga, gp]));
      expect(alice.groupOwnTexts(groupId)).toContain(gp);
      expect(phone.groupOwnTexts(groupId)).toContain(ga);
    },
    T,
  );

  it(
    "recovers an account on a new phone reusing the revoked device's exact registrationId",
    async () => {
      await ensureSignalInitialized();
      const sharedRegId = 4343;
      const pin = () => String(10_000_000 + Math.floor(Math.random() * 89_999_999));

      switchPhone();
      const oldPhone = newRecoveryPhone();
      const recoveryEntropy = generateRecoveryEntropy();
      const username = uniqueUsername("sec51rec");
      const passphrase = `pass-${crypto.randomUUID().slice(0, 8)}`;
      const reg = await withForcedRegistrationId(sharedRegId, () =>
        registerUser({
          ...oldPhone.deps,
          username,
          recoveryEntropy: recoveryEntropy.slice(),
          passphrase,
          deviceName: "old phone",
          appPin: pin(),
        }),
      );
      expect((await oldPhone.deps.identityStore.getLocalIdentity())?.registrationId).toBe(sharedRegId);

      switchPhone();
      const newPhone = newRecoveryPhone();
      const rec = await withForcedRegistrationId(sharedRegId, () =>
        recoverOnThisPhone({
          ...newPhone.deps,
          recoveryEntropy: recoveryEntropy.slice(),
          passphrase,
          deviceName: "recovered phone",
          appPin: pin(),
        }),
      );
      expect(rec.userId).toBe(reg.userId);
      expect(rec.removedDeviceIds).toEqual([reg.deviceId]);
      expect((await newPhone.deps.identityStore.getLocalIdentity())?.registrationId).toBe(sharedRegId);

      const oldErr = await oldPhone.deps.accountsApi.getDeviceLists(reg.userId, 1).catch((e) => e);
      expect(oldErr).toBeInstanceOf(ApiError);
      expect((oldErr as ApiError).status).toBe(401);
      const lists = await newPhone.deps.accountsApi.getDeviceLists(rec.userId, 1);
      expect(lists.length).toBeGreaterThanOrEqual(2);
    },
    T,
  );
});
