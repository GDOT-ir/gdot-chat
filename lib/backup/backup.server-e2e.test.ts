/**
 * Phase 3 round 3 — encrypted backup file, over the real API + Postgres (server E2E).
 * Alice's phone has 1:1 and group history (texts both ways, media from Bob, a disappearing chat);
 * she makes a backup file. Then:
 *  - a fresh phone of the same account (linked, empty) restores it: same chats and messages, no
 *    disappearing-message content, a "restored" line in each chat, media decrypts, and 1:1 +
 *    group messaging still works both ways afterwards;
 *  - the same phone restores its own older backup on top of newer chats (merge, no duplicates);
 *  - another account's phone refuses the file and changes nothing;
 *  - a cut-off copy of the file is refused and changes nothing.
 * Every test registers its own fresh accounts, chats and groups. Run with: npm run test:server-e2e
 */
import { describe, expect, it } from "vitest";

import { ensureConversation } from "@/lib/auth/start-conversation";
import { RESTORED_LINE, RESTORED_LINE_EXISTING } from "@/lib/backup/backup-importer";
import type { LocalMessage } from "@/lib/db/types";
import { MemoryRandomAccessFile } from "@/lib/media/random-access-file";
import { createClientStack, pumpAll, type ClientStack } from "@/lib/test/server-e2e/client-stack";
import { cleanRecording } from "@/lib/test/media-fixtures";

const T = 300_000;
const unique = (who: string) => who + "-" + crypto.randomUUID().slice(0, 8);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const PASS = () => "backup e2e " + crypto.randomUUID();

const chatWith = (from: ClientStack, to: ClientStack) =>
  ensureConversation({ conversationStore: from.conversationStore, peerUserId: to.userId, peerUsername: to.username, peerDeviceId: to.deviceId });

const all = (s: ClientStack, conversationId: string): LocalMessage[] => [...s.messageStore.messages.values()].filter((m) => m.conversationId === conversationId);
const content = (s: ClientStack, conversationId: string) => all(s, conversationId).filter((m) => m.kind !== "system");

async function group(creator: ClientStack, members: ClientStack[]) {
  const g = await creator.groupsApi.create({ memberUserIds: members.map((m) => m.userId) });
  await creator.groupSyncService.syncGroup(g.id, g);
  for (const m of members) await m.syncService.syncGroups();
  await pumpAll([creator, ...members]);
  return g.id;
}

async function downloadAll(s: ClientStack, conversationId: string) {
  for (const m of content(s, conversationId).filter((x) => x.attachmentId)) {
    for (let i = 0; i < 100; i++) {
      const row = await s.stores.attachmentStore.get(m.attachmentId!);
      if (row?.transferState === "available") break;
      if (i % 20 === 0) await s.mediaTransfer!.downloadAttachment(m.attachmentId!).catch(() => undefined);
      await sleep(50);
    }
  }
}

async function until(stacks: ClientStack[], ok: () => boolean) {
  for (let i = 0; i < 60 && !ok(); i++) {
    await pumpAll(stacks);
    await sleep(50);
  }
  expect(ok()).toBe(true);
}

/** Alice's phone with a 1:1 chat with Bob, a group with Bob and Carol and a disappearing chat with Carol. */
async function history() {
  const alice = await createClientStack(unique("b-alice"), { media: true });
  const bob = await createClientStack(unique("b-bob"), { media: true });
  const carol = await createClientStack(unique("b-carol"), { media: true });
  const dm = await chatWith(alice, bob);
  const dmBob = await chatWith(bob, alice);
  const dmCarol = await chatWith(alice, carol);
  const gid = await group(alice, [bob, carol]);
  const stacks = [alice, bob, carol];
  for (let i = 0; i < 4; i++) {
    await alice.syncService.sendOutgoing(dm.id, "to bob " + i + " " + crypto.randomUUID());
    await bob.syncService.sendOutgoing(dmBob.id, "from bob " + i + " " + crypto.randomUUID());
    await alice.syncService.sendGroupOutgoing(gid, "to group " + i + " " + crypto.randomUUID());
    await carol.syncService.sendGroupOutgoing(gid, "from carol " + i + " " + crypto.randomUUID());
  }
  const uri = "mem://voice-" + crypto.randomUUID();
  const voice = cleanRecording({ totalSize: 9_000 + Math.floor(Math.random() * 4_000), seed: 1 + Math.floor(Math.random() * 1000) });
  bob.mediaFiles.set(uri, voice);
  await bob.syncService.sendOutgoingMedia(dmBob.id, { uri, kind: "voice", mimeType: "audio/m4a", durationMs: 1200 });
  // Disappearing chat: its messages must never be in the backup.
  await alice.disappearing.setConversationTimer(dmCarol.id, 3600);
  await pumpAll(stacks);
  const secret = "vanishing " + crypto.randomUUID();
  await alice.syncService.sendOutgoing(dmCarol.id, secret);
  await pumpAll(stacks);
  await downloadAll(alice, dm.id);
  return { alice, bob, carol, dm, dmBob, dmCarol, gid, stacks, voice, secret };
}

async function makeBackup(s: ClientStack, passphrase: string) {
  const r = await s.backupService.create({ pin: s.historyPin.value, passphrase, confirm: passphrase, mediaMode: "all" });
  return { ...r, bytes: s.backupFiles.get(r.uri)!.bytes().slice() };
}

function giveFile(to: ClientStack, bytes: Uint8Array) {
  const uri = "backup://copied/" + crypto.randomUUID() + ".gdotbk";
  to.backupFiles.set(uri, new MemoryRandomAccessFile(bytes.slice()));
  return uri;
}

const texts = (s: ClientStack, id: string) => content(s, id).map((m) => [m.clientId, m.direction, m.kind === "text" ? m.plaintext : m.kind]).sort();

describe("encrypted backup file (server E2E)", () => {
  it(
    "a fresh phone of the same account restores 1:1 + group history and keeps messaging both ways",
    async () => {
      const h = await history();
      const pass = PASS();
      const file = await makeBackup(h.alice, pass);
      expect(file.counts.messages).toBeGreaterThanOrEqual(17);

      const fresh = await createClientStack(unique("b-new"), { linkFrom: h.alice, media: true });
      await fresh.syncService.syncGroups();
      await pumpAll([...h.stacks, fresh]);
      const uri = giveFile(fresh, file.bytes);
      expect((await fresh.backupService.peek(uri)).app).toBe("gdot-e2e");
      const report = await fresh.backupService.restore({ pin: fresh.historyPin.value, passphrase: pass, uri, restoreSettings: true, freshInstall: true });
      expect(report.identityConflicts).toEqual([]);

      const dmNew = (await fresh.conversationStore.getByPeer(h.bob.userId))!;
      expect(dmNew).toBeTruthy();
      for (const [src, dst] of [
        [h.dm.id, dmNew.id],
        [h.gid, h.gid],
      ] as const) {
        expect(texts(fresh, dst)).toEqual(texts(h.alice, src));
        const lines = all(fresh, dst).filter((m) => m.kind === "system" && m.plaintext === RESTORED_LINE);
        expect(lines).toHaveLength(1);
      }
      // The disappearing chat's content never left Alice's phone.
      // (Its timer notice is a system line, which may be kept; no user message from it is.)
      const kept = all(h.alice, h.dm.id).length + all(h.alice, h.gid).length;
      const carolSystem = all(h.alice, h.dmCarol.id).filter((m) => m.kind === "system").length;
      expect(file.counts.messages).toBeGreaterThanOrEqual(kept);
      expect(file.counts.messages).toBeLessThanOrEqual(kept + carolSystem);
      const dmCarolNew = await fresh.conversationStore.getByPeer(h.carol.userId);
      if (dmCarolNew) expect(content(fresh, dmCarolNew.id)).toEqual([]);
      expect([...fresh.messageStore.messages.values()].some((m) => m.plaintext.includes(h.secret))).toBe(false);
      // Bob's voice note came along and is readable.
      const voiceMsg = content(fresh, dmNew.id).find((m) => m.kind === "voice")!;
      expect((await fresh.stores.attachmentStore.get(voiceMsg.attachmentId!))?.transferState).toBe("available");
      // Nothing half-done is left.
      expect(await fresh.backupStore.getState()).toMatchObject({ restoreId: null });

      // New messages after the restore, both ways, in 1:1 and the group.
      const fromBob = "after restore " + crypto.randomUUID();
      await h.bob.syncService.sendOutgoing(h.dmBob.id, fromBob);
      const inGroup = "group after restore " + crypto.randomUUID();
      await h.carol.syncService.sendGroupOutgoing(h.gid, inGroup);
      await until([...h.stacks, fresh], () => content(fresh, dmNew.id).some((m) => m.plaintext === fromBob) && content(fresh, h.gid).some((m) => m.plaintext === inGroup));
      const reply = "reply from restored phone " + crypto.randomUUID();
      await fresh.syncService.sendOutgoing(dmNew.id, reply);
      const groupReply = "group reply from restored phone " + crypto.randomUUID();
      await fresh.syncService.sendGroupOutgoing(h.gid, groupReply);
      await until([...h.stacks, fresh], () => content(h.bob, h.dmBob.id).some((m) => m.plaintext === reply) && content(h.carol, h.gid).some((m) => m.plaintext === groupReply));
    },
    T,
  );

  it(
    "the same phone restores an older backup on top of newer chats: merged, nothing doubled",
    async () => {
      const h = await history();
      const pass = PASS();
      const file = await makeBackup(h.alice, pass);
      const later = "later " + crypto.randomUUID();
      await h.bob.syncService.sendOutgoing(h.dmBob.id, later);
      await until(h.stacks, () => content(h.alice, h.dm.id).some((m) => m.plaintext === later));
      const before = texts(h.alice, h.dm.id);
      const beforeGroup = texts(h.alice, h.gid);
      const settingsBefore = h.alice.backupSettings.applied;

      const report = await h.alice.backupService.restore({ pin: h.alice.historyPin.value, passphrase: pass, uri: giveFile(h.alice, file.bytes), restoreSettings: false, freshInstall: false });
      expect(report.merged).toBeGreaterThan(0);
      expect(texts(h.alice, h.dm.id)).toEqual(before);
      expect(texts(h.alice, h.gid)).toEqual(beforeGroup);
      expect(all(h.alice, h.dm.id).filter((m) => m.kind === "system" && m.plaintext === RESTORED_LINE_EXISTING)).toHaveLength(1);
      expect(h.alice.backupSettings.applied).toBe(settingsBefore);
      // The disappearing chat is still exactly as it was (the secret is still there, once).
      expect(content(h.alice, h.dmCarol.id).filter((m) => m.plaintext === h.secret)).toHaveLength(1);
    },
    T,
  );

  it(
    "another account's phone refuses the file, and a cut-off copy is refused; nothing changes",
    async () => {
      const h = await history();
      const pass = PASS();
      const file = await makeBackup(h.alice, pass);
      const sizeBefore = h.carol.messageStore.messages.size;
      await expect(h.carol.backupService.restore({ pin: h.carol.historyPin.value, passphrase: pass, uri: giveFile(h.carol, file.bytes), restoreSettings: true, freshInstall: false })).rejects.toMatchObject({ code: "WRONG_ACCOUNT" });
      expect(h.carol.messageStore.messages.size).toBe(sizeBefore);

      const fresh = await createClientStack(unique("b-new2"), { linkFrom: h.alice, media: true });
      const cut = file.bytes.slice(0, file.bytes.length - 40);
      await expect(fresh.backupService.restore({ pin: fresh.historyPin.value, passphrase: pass, uri: giveFile(fresh, cut), restoreSettings: true, freshInstall: true })).rejects.toMatchObject({ code: expect.stringMatching(/TRUNCATED|CORRUPT/) });
      expect([...fresh.messageStore.messages.values()].filter((m) => m.plaintext.startsWith("to bob"))).toHaveLength(0);
      expect(await fresh.backupStore.getState()).toMatchObject({ restoreId: null });
    },
    T,
  );
});
