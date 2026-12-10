/**
 * Phase 2 round 9 end to end over the real API + Postgres: device approval policies.
 *   - a longer waiting time is the account's: the new phone stays pending for 72 h (not 48), then
 *     gets 1:1 + group traffic; contacts see one "rules changed" notice;
 *   - "two devices to add": a waiting-time add is refused by the client AND by the server; a
 *     two-device add and the recovery code still work;
 *   - weakening needs the recovery code (the server refuses a phone-signed weaker list);
 *   - removing a device with two OTHER devices over the own-device Signal channel (policy on);
 *     one device alone is refused by the server; USK unchanged; contacts see one removal.
 * Fresh accounts, keys and groups per test; server clock offsets are reset after each test.
 */
import { afterEach, describe, expect, inject, it } from "vitest";

import { ensureConversation } from "@/lib/auth/start-conversation";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import { DeviceLinkError, approveLinkPending, inspectLink, startLink } from "@/lib/identity/device-linking";
import { LibSignalAdapter } from "@/lib/crypto/libsignal-adapter";
import { HardwareKeys } from "@/lib/identity/hardware-keys";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";
import { createPhoneStores } from "@/lib/test/memory-phone";
import { ApiClient } from "@/lib/api/api-client";
import { MemoryAuthStore } from "@/lib/session/memory-auth-store";
import { LinkSessionsApi } from "@/lib/api/link-sessions-api";
import { accountKeysOf, buildDeviceList, endorsedPendingEntry, signListWithDsk } from "@/lib/identity/device-list";
import { DEFAULT_POLICY, type DevicePolicy } from "@/lib/identity/types";
import { fetchVerifiedChain } from "@/lib/test/identity-fixtures";
import { approverDepsOf, createClientStack, pumpAll, setE2eClockOffset, type ClientStack } from "@/lib/test/server-e2e/client-stack";

const T = 300_000;
const H = 3600_000;
const apiUrl = () => inject("apiUrl");
const STRICT: DevicePolicy = { pendingWindowHours: 72, addMode: "cosign", removeByDevices: "off" };

afterEach(async () => {
  await setE2eClockOffset(apiUrl(), 0);
});

async function sendDirect(from: ClientStack, to: ClientStack, text: string) {
  const conv = await ensureConversation({ conversationStore: from.conversationStore, peerUserId: to.userId, peerUsername: to.username, peerDeviceId: to.deviceId });
  await from.syncService.sendOutgoing(conv.id, text);
}
const incoming = (s: ClientStack) => [...s.messageStore.messages.values()].filter((m) => m.direction === "incoming").map((m) => m.plaintext);

async function befriend(a: ClientStack, b: ClientStack) {
  for (const [x, y] of [[a, b], [b, a]] as const)
    await ensureConversation({ conversationStore: x.conversationStore, peerUserId: y.userId, peerUsername: y.username, peerDeviceId: y.deviceId });
}

async function groupOf(creator: ClientStack, members: ClientStack[]) {
  const group = await creator.groupsApi.create({ memberUserIds: members.map((m) => m.userId) });
  await creator.groupSyncService.syncGroup(group.id, group);
  for (const m of members) await m.syncService.syncGroups();
  await pumpAll([creator, ...members]);
  return group.id;
}

async function latestList(s: ClientStack) {
  return (await fetchVerifiedChain(s.accountsApi, s.userId, s.identity!.own.mikPublic)).at(-1)!;
}

/** The list a phone would sign by hand (bypassing the client's own checks) and what the real server says to it. */
async function submitByHand(s: ClientStack, build: (prev: Awaited<ReturnType<typeof latestList>>) => Promise<{ wire: Uint8Array }>) {
  const prev = await latestList(s);
  const { wire } = await build(prev);
  return s.accountsApi.submitDeviceList(s.userId, { signedDeviceListBase64: bytesToBase64(wire) });
}

describe("approval policies (server E2E)", () => {
  it(
    "a 72 h waiting time is the account's: still pending after 48 h, active after 72 h; the contact sees one 'rules changed' notice; 1:1 + group flow",
    async () => {
      const alice = await createClientStack("pwa");
      const carol = await createClientStack("pwc");
      await befriend(alice, carol);
      const groupId = await groupOf(alice, [carol]);

      await alice.strengthenPolicy({ pendingWindowHours: 72, addMode: "pending", removeByDevices: "off" });
      expect(alice.deviceLinkService.store.getState().policy).toEqual({ pendingWindowHours: 72, addMode: "pending", removeByDevices: "off" });

      const phone = await createClientStack("pwp", { qrLinkFrom: { from: alice, mode: "pending" } });
      const at = phone.linked!.activatesAt!;
      expect(phone.linked!.state).toBe("PENDING");
      expect(at).toBeGreaterThan(Date.now() + 72 * H - 120_000);
      expect(at).toBeLessThan(Date.now() + 72 * H + 120_000);

      // Carol learned of the change once, as plain information (it only got stricter).
      await carol.peerDirectory.verifiedDevices(alice.userId, { force: true });
      await carol.peerDirectory.settled();
      const notices = carol.identityAlerts.list("contact_policy_changed").filter((a) => a.userId === alice.userId);
      expect(notices.map((n) => n.severity)).toEqual(["info"]);

      // 48 h later the phone is STILL pending (the old fixed window would have activated it).
      await setE2eClockOffset(apiUrl(), 48 * H + 120_000);
      await phone.deviceLinkService.refresh();
      expect(phone.deviceLinkService.store.getState().thisDevice?.state).toBe("PENDING");
      expect(await carol.verifiedDeviceIds(alice.userId)).not.toContain(phone.deviceId);

      await setE2eClockOffset(apiUrl(), 72 * H + 120_000);
      await phone.deviceLinkService.refresh();
      expect(phone.deviceLinkService.store.getState().thisDevice?.state).toBe("ACTIVE");
      expect(await carol.verifiedDeviceIds(alice.userId)).toContain(phone.deviceId);
      await pumpAll([alice, phone, carol]);
      const t = `1:1 ${crypto.randomUUID()}`;
      const g = `group ${crypto.randomUUID()}`;
      await sendDirect(carol, alice, t);
      await carol.syncService.sendGroupOutgoing(groupId, g);
      await pumpAll([alice, phone, carol]);
      for (const s of [alice, phone]) {
        expect(incoming(s)).toContain(t);
        expect(s.groupTexts(groupId)).toContain(g);
      }
      expect(notices).toHaveLength(1);
    },
    T,
  );

  it(
    "'two devices to add': a waiting-time add is refused by the client and by the server; two devices and the recovery code still add",
    async () => {
      const alice = await createClientStack("tda");
      const laptop = await createClientStack("tdl", { linkFrom: alice });
      const carol = await createClientStack("tdc");
      await befriend(alice, carol);
      await befriend(laptop, carol); // the laptop knows Carol too (else her 1:1 would be a message request there)
      const groupId = await groupOf(alice, [carol]);
      await alice.strengthenPolicy(STRICT);
      await laptop.deviceLinkService.refresh();
      expect(laptop.deviceLinkService.store.getState().policy).toEqual(STRICT);

      const versionBefore = (await latestList(alice)).list.version;

      // Server: a hand-built waiting-time add (what a stolen phone with a patched client would send).
      const stores = createPhoneStores();
      const hw = new HardwareKeys({ native: new MemoryNativeKeyBackend("STRONGBOX"), software: new SoftwareKeyBackend(new MemorySecretStorage()) });
      const started = await startLink({
        linkApi: new LinkSessionsApi(new ApiClient(new MemoryAuthStore(), apiUrl())),
        engine: new LibSignalAdapter(stores.identityStore, stores.cryptoKeyStore, stores.sessionStore),
        hardwareKeys: hw,
        deviceName: "stolen-phone attempt",
        otkCount: 5,
      });
      const scanned = await inspectLink(alice.linkSessionsApi, started.qr);
      const deps = await approverDepsOf(alice);
      await expect(approveLinkPending(deps, scanned)).rejects.toMatchObject({ code: "POLICY_REFUSES" });
      await expect(approveLinkPending(deps, scanned)).rejects.toBeInstanceOf(DeviceLinkError);

      const own = (await alice.stores.ownIdentityStore.get())!;
      await expect(
        submitByHand(alice, async (prev) => {
          const issuedAt = Date.now();
          const entry = await endorsedPendingEntry({
            hardwareKeys: alice.signingKeys!,
            endorserDeviceId: own.deviceId,
            endorserAlias: own.dskAlias,
            accountId: own.accountId,
            device: scanned.keys,
            addedInVersion: prev.list.version + 1,
            issuedAt,
            windowMs: 72 * H,
            encName: new Uint8Array(0),
          });
          return signListWithDsk(
            alice.signingKeys!,
            own.deviceId,
            buildDeviceList({ prev, account: accountKeysOf(prev.list), devices: [...prev.list.devices, entry], issuedAt }),
            own.dskAlias,
          );
        }),
      ).rejects.toMatchObject({ message: expect.stringMatching(/PENDING_ADD_FORBIDDEN_BY_POLICY/) });
      expect((await latestList(alice)).list.version).toBe(versionBefore);

      // Two devices: works. Recovery code: works.
      const viaTwo = await createClientStack("tdp", { qrLinkFrom: { from: alice, mode: "cosign", cosigner: laptop } });
      expect(viaTwo.linked!.state).toBe("ACTIVE");
      const viaMik = await createClientStack("tdm", { qrLinkFrom: { from: alice, mode: "mik" } });
      expect(viaMik.linked!.state).toBe("ACTIVE");
      expect((await latestList(alice)).list.devices).toHaveLength(4);

      for (const s of [laptop, viaTwo, viaMik]) await s.deviceLinkService.refresh(); // group catch-up on activation
      await pumpAll([alice, laptop, viaTwo, viaMik, carol]);
      expect(await carol.verifiedDeviceIds(alice.userId)).toEqual([alice.deviceId, laptop.deviceId, viaTwo.deviceId, viaMik.deviceId].sort());
      const t = `1:1 ${crypto.randomUUID()}`;
      const g = `group ${crypto.randomUUID()}`;
      await sendDirect(carol, alice, t);
      await carol.syncService.sendGroupOutgoing(groupId, g);
      await pumpAll([alice, laptop, viaTwo, viaMik, carol]);
      for (const s of [alice, laptop, viaTwo, viaMik]) {
        expect({ who: s.label, texts: incoming(s) }).toEqual({ who: s.label, texts: expect.arrayContaining([t]) });
        expect({ who: s.label, texts: s.groupTexts(groupId) }).toEqual({ who: s.label, texts: expect.arrayContaining([g]) });
      }
    },
    T,
  );

  it(
    "weakening needs the recovery code: a phone-signed weaker list is refused by the server; with the code it works and the contact is warned",
    async () => {
      const alice = await createClientStack("wka");
      const carol = await createClientStack("wkc");
      await befriend(alice, carol);
      await carol.peerDirectory.verifiedDevices(alice.userId, { force: true }); // first sight: no notice yet
      await alice.strengthenPolicy(STRICT);
      await carol.peerDirectory.verifiedDevices(alice.userId, { force: true });
      const own = (await alice.stores.ownIdentityStore.get())!;
      const v = (await latestList(alice)).list.version;
      for (const weaker of [{ ...STRICT, pendingWindowHours: 48 }, { ...STRICT, addMode: "pending" as const }, { ...STRICT, removeByDevices: "cosign" as const }]) {
        await expect(
          submitByHand(alice, (prev) =>
            signListWithDsk(alice.signingKeys!, own.deviceId, buildDeviceList({ prev, account: accountKeysOf(prev.list), devices: prev.list.devices, issuedAt: Date.now(), policy: weaker }), own.dskAlias),
          ),
        ).rejects.toMatchObject({ message: expect.stringMatching(/POLICY_WEAKEN_NEEDS_MIK/) });
      }
      expect((await latestList(alice)).list.version).toBe(v);

      await alice.changePolicyWithRecovery(DEFAULT_POLICY);
      expect((await latestList(alice)).list.policy).toEqual(DEFAULT_POLICY);
      await carol.peerDirectory.verifiedDevices(alice.userId, { force: true });
      await carol.peerDirectory.settled();
      expect(carol.identityAlerts.list("contact_policy_changed").filter((a) => a.userId === alice.userId).map((a) => a.severity)).toEqual(["info", "warning"]);
    },
    T,
  );

  it(
    "two devices remove a third without the recovery code (policy on): over the own-device channel; USK unchanged; one device alone is refused; contacts see one removal; traffic flows",
    async () => {
      const alice = await createClientStack("rma");
      const bob = await createClientStack("rmb");
      const laptop = await createClientStack("rml", { linkFrom: alice });
      const tablet = await createClientStack("rmt", { linkFrom: alice });
      await befriend(alice, bob);
      await befriend(laptop, bob);
      const groupId = await groupOf(bob, [alice]);
      for (const s of [laptop, tablet]) await s.syncService.syncGroups();
      await pumpAll([alice, bob, laptop, tablet]);

      // Off by default: nobody can ask.
      await expect(alice.removalCosign.request(tablet.deviceId)).rejects.toMatchObject({ code: "POLICY_REFUSES" });
      await alice.changePolicyWithRecovery({ ...DEFAULT_POLICY, removeByDevices: "cosign" });
      for (const s of [laptop, tablet]) await s.deviceLinkService.refresh();
      expect(laptop.deviceLinkService.store.getState().policy.removeByDevices).toBe("cosign");

      const own = (await alice.stores.ownIdentityStore.get())!;
      const uskBefore = (await latestList(alice)).list.uskPublic;
      const before = (await latestList(alice)).list.version;

      // One device alone: the real server refuses.
      await expect(
        submitByHand(alice, (prev) =>
          signListWithDsk(
            alice.signingKeys!,
            own.deviceId,
            buildDeviceList({
              prev,
              account: accountKeysOf(prev.list),
              devices: prev.list.devices.filter((d) => d.deviceId !== tablet.deviceId),
              removed: [{ deviceId: tablet.deviceId, reason: "REVOKE" }],
              issuedAt: Date.now(),
            }),
            own.dskAlias,
          ),
        ),
      ).rejects.toMatchObject({ message: expect.stringMatching(/DSK_CANNOT_REVOKE/) });
      expect((await latestList(alice)).list.version).toBe(before);

      // Two devices: alice asks, the laptop receives it over Signal and approves.
      expect(await alice.removalCosign.request(tablet.deviceId)).toBe(1);
      await pumpAll([alice, bob, laptop, tablet]);
      const [req] = laptop.removalCosign.incoming();
      expect(req).toMatchObject({ targetDeviceId: tablet.deviceId, firstDeviceId: alice.deviceId });
      expect(tablet.removalCosign.incoming()).toHaveLength(0); // the device being removed is never asked
      await laptop.removalCosign.approve(req!.requestId);

      const last = await latestList(alice);
      expect(last.signer.kind).toBe("DSK2");
      expect(last.list.devices.map((d) => d.deviceId).sort()).toEqual([alice.deviceId, laptop.deviceId].sort());
      expect(last.list.removed).toEqual([{ deviceId: tablet.deviceId, reason: "REVOKE" }]);
      expect(last.list.uskPublic).toEqual(uskBefore);
      expect(await tablet.accountsApi.getDeviceLists(alice.userId, 1).then(() => 200, (e: { status?: number }) => e.status)).toBe(401);

      // Bob: exactly one removal for the tablet, and the traffic still flows 1:1 and in the group.
      await bob.peerDirectory.verifiedDevices(alice.userId, { force: true });
      await bob.peerDirectory.settled();
      expect(bob.identityAlerts.list("contact_device_removed").filter((a) => a.userId === alice.userId && a.key.endsWith(tablet.deviceId))).toHaveLength(1);
      const d1 = `d-${crypto.randomUUID()}`;
      const g1 = `g-${crypto.randomUUID()}`;
      await sendDirect(bob, alice, d1);
      await bob.syncService.sendGroupOutgoing(groupId, g1);
      await pumpAll([alice, bob, laptop]);
      for (const s of [alice, laptop]) {
        expect(incoming(s)).toContain(d1);
        expect(s.groupTexts(groupId)).toContain(g1);
      }
      await tablet.syncService.pullPending().catch(() => undefined);
      expect(incoming(tablet)).not.toContain(d1);
      const back = `back-${crypto.randomUUID()}`;
      await sendDirect(laptop, bob, back);
      await pumpAll([alice, bob, laptop]);
      expect(incoming(bob)).toContain(back);
    },
    T,
  );
});
