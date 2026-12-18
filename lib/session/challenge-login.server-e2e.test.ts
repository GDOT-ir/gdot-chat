/**
 * Server E2E (Phase 1 step 6): with the identity flag on, the API has no
 * passwords at all. MIK phones log in only by signing a single-use challenge with their identity
 * key AND their hardware DSK, talk 1:1 and in groups, and:
 *  - an attacker gets nothing (legacy endpoints gone, wrong keys / replays / foreign origin 401);
 *  - a revoked device can no longer refresh or log in (SEC-14);
 *  - a pending (QR-added, not yet active) device receives nothing — 1:1 or group — and cannot
 *    send, until the MIK activates it; then it receives both.
 * Own API instance on the shared throwaway Postgres; every account / phone is fresh.
 */
import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import { ApiClient, ApiError } from "@/lib/api/api-client";
import { AuthApi } from "@/lib/api/auth-api";
import { signLoginChallenge } from "@/lib/auth/challenge-login";
import { getSignalCryptoProvider } from "@/lib/crypto/resolve-signal-provider";
import { DSK_ALIAS, HardwareKeys } from "@/lib/identity/hardware-keys";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { MemoryAuthStore } from "@/lib/session/memory-auth-store";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";
import { startApi, type ApiInstance } from "@/lib/test/server-e2e/api-process";
import { pumpAll, type ClientStack } from "@/lib/test/server-e2e/client-stack";
import { ensureConversation } from "@/lib/auth/start-conversation";
import {
  loginPhone,
  newMikAccount,
  newMikPhone,
  newMikUser,
  phoneSigner,
  signInMikPhone,
} from "@/lib/test/server-e2e/mik-phone";

const T = 180_000;
let api: ApiInstance;

beforeAll(async () => {
  api = await startApi({
    environment: "Testing",
    connectionString: inject("pgConnectionString"),
    env: {
      Jwt__SigningKey: randomBytes(32).toString("hex"),
      Identity__MultiDeviceEnabled: "true",
      Kt__SigningKey: randomBytes(32).toString("base64"),
    },
  });
}, T);

afterAll(async () => {
  await api?.stop();
});

const anonAuth = () => new AuthApi(new ApiClient(new MemoryAuthStore(), api.apiUrl));
const opts = () => ({ baseUrl: api.apiUrl });

async function status(p: Promise<unknown>): Promise<number> {
  try {
    await p;
    return 200;
  } catch (e) {
    if (e instanceof ApiError) return e.status;
    throw e;
  }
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

/** Accept each other as contacts (otherwise first messages land in message requests). */
async function befriend(...stacks: ClientStack[]) {
  for (const a of stacks)
    for (const b of stacks)
      if (a !== b && a.userId !== b.userId)
        await ensureConversation({ conversationStore: a.conversationStore, peerUserId: b.userId, peerUsername: b.username, peerDeviceId: b.deviceId });
}

const incomingTexts = (s: ClientStack) =>
  [...s.messageStore.messages.values()].filter((m) => m.direction === "incoming").map((m) => m.plaintext);

describe("challenge-response login (server E2E, legacy auth removed)", () => {
  it(
    "MIK phones log in with identity key + hardware DSK only, and chat 1:1 and in a group",
    async () => {
      const alice = await newMikUser("alice", opts());
      const bob = await newMikUser("bob", opts());
      expect(alice.stack.userId).toBe(alice.acct.accountId);
      expect(alice.stack.deviceId).toBe(alice.phone.deviceId);

      await befriend(alice.stack, bob.stack);
      const t1 = `a→b ${crypto.randomUUID()}`;
      await sendDirect(alice.stack, bob.stack, t1);
      await pumpAll([alice.stack, bob.stack]);
      expect(incomingTexts(bob.stack)).toContain(t1);
      const t2 = `b→a ${crypto.randomUUID()}`;
      await sendDirect(bob.stack, alice.stack, t2);
      await pumpAll([alice.stack, bob.stack]);
      expect(incomingTexts(alice.stack)).toContain(t2);

      const group = await alice.stack.groupsApi.create({ memberUserIds: [bob.stack.userId] });
      await alice.stack.groupSyncService.syncGroup(group.id, group);
      await bob.stack.syncService.syncGroups();
      await pumpAll([alice.stack, bob.stack]);
      const g1 = `group ${crypto.randomUUID()}`;
      await alice.stack.syncService.sendGroupOutgoing(group.id, g1);
      await pumpAll([alice.stack, bob.stack]);
      expect(bob.stack.groupTexts(group.id)).toContain(g1);
      const g2 = `group back ${crypto.randomUUID()}`;
      await bob.stack.syncService.sendGroupOutgoing(group.id, g2);
      await pumpAll([alice.stack, bob.stack]);
      expect(alice.stack.groupTexts(group.id)).toContain(g2);

      // Tokens rotate through the normal refresh path.
      const refreshed = await anonAuth().refresh((await alice.stack.authStore.getRefreshToken())!);
      expect(refreshed.deviceId).toBe(alice.phone.deviceId);
    },
    T,
  );

  it(
    "an attacker gets nothing: no legacy endpoints, wrong keys, replays and foreign origins all fail",
    async () => {
      const victim = await newMikUser("victim", opts());
      const p = victim.phone;
      const device = { deviceName: "x", registrationId: 1, identityKeyPublicBase64: "AA==", signedPreKey: { keyId: 1, publicKeyBase64: "AA==", signatureBase64: "AA==" }, oneTimePreKeys: [] };
      const anon = anonAuth();
      // The client no longer has these calls at all; the raw endpoints are gone server-side too.
      const raw = new ApiClient(new MemoryAuthStore(), api.apiUrl);
      expect(await status(raw.post("/auth/register", { username: `x${Date.now()}`, password: "password-123", device }))).toBe(404);
      expect(await status(raw.post("/auth/login", { username: victim.acct.username, password: "password-123" }))).toBe(404);
      expect(await status(raw.post("/auth/login-new-device", { username: victim.acct.username, password: "password-123", device }))).toBe(404);
      expect(await status(raw.post("/auth/device-link", { token: "t".repeat(32), device }))).toBe(404);
      expect(await status(victim.stack.apiClient.post("/devices/link-tokens"))).toBe(404);

      // Stolen identity key, but a different DSK (the real one never leaves the phone's hardware).
      const otherHw = new HardwareKeys({ native: new MemoryNativeKeyBackend("SE"), software: new SoftwareKeyBackend(new MemorySecretStorage()) });
      await otherHw.createSigningKey(DSK_ALIAS);
      let ch = await anon.createChallenge(p.deviceId);
      expect(await status(anon.verifyChallenge(await signLoginChallenge(ch, { ...phoneSigner(p), hardwareKeys: otherHw })))).toBe(401);

      // Real DSK, but some other identity key.
      const wrongId = (await getSignalCryptoProvider().generateEcKeyPair()).privateKey;
      ch = await anon.createChallenge(p.deviceId);
      expect(await status(anon.verifyChallenge(await signLoginChallenge(ch, { ...phoneSigner(p), identityPrivateKey: async () => wrongId.slice() })))).toBe(401);

      // A phishing relay that rewrites the origin: the phone's signature no longer matches.
      ch = await anon.createChallenge(p.deviceId);
      const relayed = await signLoginChallenge({ ...ch, origin: "evil.example" }, phoneSigner(p, "evil.example"));
      expect(await status(anon.verifyChallenge(relayed))).toBe(401);
      // …and the honest app refuses to sign it at all.
      await expect(signLoginChallenge({ ...ch, origin: "evil.example" }, phoneSigner(p))).rejects.toMatchObject({ code: "WRONG_ORIGIN" });

      // A correct answer works exactly once; a replay is refused.
      ch = await anon.createChallenge(p.deviceId);
      const good = await signLoginChallenge(ch, phoneSigner(p));
      expect((await anon.verifyChallenge(good)).deviceId).toBe(p.deviceId);
      expect(await status(anon.verifyChallenge(good))).toBe(401);
      // Signed for another device's challenge id → refused.
      const other = await newMikUser("bystander", opts());
      const ch2 = await anon.createChallenge(other.phone.deviceId);
      expect(await status(anon.verifyChallenge({ ...(await signLoginChallenge(ch, phoneSigner(p))), challengeId: ch2.challengeId }))).toBe(401);
      // Unknown device: same 401, nothing leaks.
      ch = await anon.createChallenge(crypto.randomUUID());
      expect(await status(anon.verifyChallenge(await signLoginChallenge(ch, phoneSigner(p))))).toBe(401);
    },
    T,
  );

  it(
    "a revoked device can no longer refresh or log in (SEC-14), the remaining phone keeps working",
    async () => {
      const acct = newMikAccount(api.apiUrl);
      const a = await newMikPhone();
      await acct.create(a);
      const b = await newMikPhone();
      await acct.addPending(b, a);
      await acct.activate(b);
      const aStack = await signInMikPhone("rva", acct, a, opts());
      const bStack = await signInMikPhone("rvb", acct, b, opts());
      const bLatest = await anonAuth().refresh((await bStack.authStore.getRefreshToken())!);
      expect(bLatest.deviceId).toBe(b.deviceId);
      await bStack.authStore.setTokens(bLatest);

      await acct.revoke(b);
      expect(await status(anonAuth().refresh(bLatest.refreshToken))).toBe(401);
      expect(await status(loginPhone(b, api.apiUrl))).toBe(401);
      expect(await status(bStack.devicesApi.listMyDevices())).toBe(401);
      expect((await loginPhone(a, api.apiUrl)).deviceId).toBe(a.deviceId);
      const mine = await aStack.devicesApi.listMyDevices();
      expect(mine.map((d) => d.deviceId)).toEqual([a.deviceId]);
    },
    T,
  );

  it(
    "a pending device receives nothing (1:1 or group) and cannot send until the MIK activates it",
    async () => {
      const acct = newMikAccount(api.apiUrl);
      const a = await newMikPhone();
      await acct.create(a);
      const b = await newMikPhone();
      await acct.addPending(b, a);
      const aStack = await signInMikPhone("pda", acct, a, opts());
      const bStack = await signInMikPhone("pdb", acct, b, opts()); // pending devices may log in…
      const carol = await newMikUser("carol", opts());
      await befriend(aStack, bStack, carol.stack);

      // …but carol only sees A; nothing for B, 1:1 or group.
      expect(await carol.stack.verifiedDeviceIds(acct.accountId)).toEqual([a.deviceId]);
      const t1 = `before ${crypto.randomUUID()}`;
      await sendDirect(carol.stack, aStack, t1);
      const group = await carol.stack.groupsApi.create({ memberUserIds: [acct.accountId] });
      await carol.stack.groupSyncService.syncGroup(group.id, group);
      await aStack.syncService.syncGroups();
      await pumpAll([carol.stack, aStack]);
      const g1 = `group before ${crypto.randomUUID()}`;
      await carol.stack.syncService.sendGroupOutgoing(group.id, g1);
      await pumpAll([carol.stack, aStack]);
      expect(incomingTexts(aStack)).toContain(t1);
      expect(aStack.groupTexts(group.id)).toContain(g1);
      expect(await bStack.messagesApi.getPending()).toHaveLength(0);
      await bStack.syncService.pullPending();
      expect(incomingTexts(bStack)).toHaveLength(0);

      // The pending device cannot reach anyone either.
      expect(await status(bStack.devicesApi.getPreKeyBundle(carol.stack.userId, carol.stack.deviceId))).toBe(403);
      expect(
        await status(bStack.messagesApi.send({ recipientUserId: carol.stack.userId, recipientDeviceId: carol.stack.deviceId, messageType: 3, ciphertextBase64: "AAAA" })),
      ).toBe(403);
      expect(await status(bStack.groupsApi.create({ memberUserIds: [carol.stack.userId] }))).toBe(403);

      // MIK activation → B now receives 1:1 and group traffic, and can answer.
      await acct.activate(b);
      expect(await carol.stack.verifiedDeviceIds(acct.accountId)).toEqual([a.deviceId, b.deviceId].sort());
      const t2 = `after ${crypto.randomUUID()}`;
      await sendDirect(carol.stack, aStack, t2);
      // Like a newly linked phone: sync groups, then sender-key catch-up runs over the relay.
      await bStack.syncService.syncGroups();
      await pumpAll([carol.stack, aStack, bStack]);
      const g2 = `group after ${crypto.randomUUID()}`;
      await carol.stack.syncService.sendGroupOutgoing(group.id, g2);
      await pumpAll([carol.stack, aStack, bStack]);
      expect(incomingTexts(bStack)).toContain(t2);
      expect(incomingTexts(bStack)).not.toContain(t1);
      expect(bStack.groupTexts(group.id)).toContain(g2);
      expect(bStack.groupTexts(group.id)).not.toContain(g1);
      const back = `from b ${crypto.randomUUID()}`;
      await sendDirect(bStack, carol.stack, back);
      await pumpAll([carol.stack, bStack]);
      expect(incomingTexts(carol.stack)).toContain(back);
    },
    T,
  );
});
