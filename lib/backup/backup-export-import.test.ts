/**
 * Phase 3 round 3 — backup export and restore over in-memory phones (same store interfaces as
 * SQLCipher): what is in the file and what never is (disappearing content), 1:1 / group parity of
 * the restored history and of the "restored" line, trust never downgraded, device lists and
 * membership chains re-verified, quarantine kept, merge on an existing phone, wrong account,
 * all-or-nothing rollback (failure, changed file, app killed), wrong-passphrase delay, busy lock.
 * Every test builds its own phones, accounts and data.
 */
import { randomUUID } from "node:crypto";

import { sha256 } from "@noble/hashes/sha256";
import { describe, expect, it } from "vitest";

import { BackupError, type BackupKdfFn } from "@/lib/backup/backup-crypto";
import type { BackupExportDeps } from "@/lib/backup/backup-exporter";
import { BackupFileReader } from "@/lib/backup/backup-format";
import { BackupImporter, RESTORED_LINE, RESTORED_LINE_EXISTING, type BackupImportDeps } from "@/lib/backup/backup-importer";
import { decodeBackupRecord, type BackupSettings } from "@/lib/backup/backup-records";
import { attemptDelayMs, BackupService, mergeToggles, type BackupServiceDeps } from "@/lib/backup/backup-service";
import { MemoryBackupStore } from "@/lib/db/backup-store";
import { MemoryGroupReceiptStore } from "@/lib/db/group-receipt-store";
import { MemoryGroupStore } from "@/lib/db/group-store";
import { MemoryOwnSyncStore } from "@/lib/db/own-sync-store";
import type { LocalMessage } from "@/lib/db/types";
import type { ArchiveRecord } from "@/lib/history/history-archive";
import { concatBytes } from "@/lib/identity/bytes";
import { MemoryContactTrustStore, type ContactTrust } from "@/lib/identity/contact-trust-store";
import { signContact } from "@/lib/identity/contact-verification";
import { MemoryDeviceListStore } from "@/lib/identity/device-list-store";
import { IdentityAlertStore, MemoryIdentityAlertPersistence } from "@/lib/identity/identity-alerts";
import { generateUsk, type Usk } from "@/lib/identity/usk";
import { MemoryRandomAccessFile } from "@/lib/media/random-access-file";
import { MemoryDisappearingStore } from "@/lib/session/disappearing/disappearing-store";
import { fakeAccount } from "@/lib/test/chain-fixtures";
import { chainBuilder, keys, user, type User } from "@/lib/test/membership-fixtures";
import { MemoryAttachmentStore, MemoryConversationStore, MemoryMessageStore, MemoryReactionStore } from "@/lib/test/memory-stores";

const fastKdf: BackupKdfFn = async (pw, salt) => sha256(concatBytes(pw, salt));
const PIN = "app-pin-" + randomUUID().slice(0, 8);
const PASS = "blue kettle seven wander orbit lamp";

type Clock = { now: number };

function phone(o: { userId: string; usk: Usk; clock: Clock; signers?: User[] }) {
  const messageStore = new MemoryMessageStore();
  const files = new Map<string, MemoryRandomAccessFile>();
  const alertRows = new MemoryIdentityAlertPersistence();
  const s = {
    messageStore,
    conversationStore: new MemoryConversationStore(),
    groupStore: new MemoryGroupStore(),
    reactionStore: new MemoryReactionStore(),
    attachmentStore: new MemoryAttachmentStore(),
    groupReceiptStore: new MemoryGroupReceiptStore(),
    ownSyncStore: new MemoryOwnSyncStore(() => messageStore.messages.values()),
    disappearingStore: new MemoryDisappearingStore(),
    trustStore: new MemoryContactTrustStore(),
    deviceListStore: new MemoryDeviceListStore(),
    alerts: new IdentityAlertStore(() => o.clock.now, alertRows),
    store: new MemoryBackupStore(),
  };
  const settings: { value: BackupSettings | null; applied: BackupSettings | null } = { value: { toggles: { "fast-mode": true }, theme: "ocean", media: { autoDownloadPolicy: "never" } }, applied: null };
  const exportDeps: BackupExportDeps = { ...s, openFile: async (uri) => files.get(uri)!, settings: () => settings.value };
  const importDeps: Omit<BackupImportDeps, "journal" | "ownUserId"> = {
    ...s,
    now: () => o.clock.now,
    ownUskPublic: async () => o.usk.publicKey,
    membershipSignerKey: o.signers ? () => keys(o.signers!).lookup : null,
  };
  let historyBusy = false;
  const deps: BackupServiceDeps = {
    store: s.store,
    exportDeps,
    importDeps,
    ownIdentity: async () => ({ userId: o.userId, deviceId: "dev-" + o.userId.slice(0, 6) }),
    serverBinding: () => ({ serverId: "srv-test-1", isDefault: true }),
    confirmPin: async (pin) => {
      if (pin !== PIN) throw new Error("AUTH_FAILED");
    },
    historyBusy: async () => historyBusy,
    files: {
      createTemp: async (name) => {
        const uri = "mem://backup/" + randomUUID() + "/" + name;
        const f = new MemoryRandomAccessFile(new Uint8Array(0));
        files.set(uri, f);
        let off = 0;
        return { uri, sink: { write: async (b) => void (await f.write(off, b), (off += b.length)), close: async () => undefined } };
      },
      open: async (uri) => {
        const f = files.get(uri);
        if (!f) throw new Error("no file " + uri);
        return new MemoryRandomAccessFile(f.bytes().slice());
      },
      deleteFile: async (uri) => void files.delete(uri),
    },
    applySettings: (x) => void (settings.applied = x),
    now: () => o.clock.now,
    app: "test",
    deriveFn: fastKdf,
  };
  const svc = new BackupService(deps);
  return { ...s, files, settings, svc, deps, exportDeps, importDeps, userId: o.userId, setHistoryBusy: (b: boolean) => void (historyBusy = b) };
}
type Phone = ReturnType<typeof phone>;

async function chat(p: Phone, peerUserId: string, name = "bob") {
  const id = randomUUID();
  await p.conversationStore.upsert({ id, peerUserId, peerUsername: name, peerDeviceId: randomUUID(), lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
  return id;
}

async function msg(p: Phone, conversationId: string, o: Partial<LocalMessage> & { at: number; text: string }): Promise<LocalMessage> {
  const { at, text, ...rest } = o;
  const m: LocalMessage = {
    id: randomUUID(),
    clientId: randomUUID(),
    conversationId,
    direction: "incoming",
    kind: "text",
    plaintext: text,
    status: "delivered",
    senderDeviceId: randomUUID(),
    senderUserId: randomUUID(),
    createdAt: at,
    serverEnvelopeId: randomUUID(),
    ...rest,
  };
  await p.messageStore.insert(m);
  return m;
}

/** Copy a file from one phone's memory to another's (the user moving the file). */
function carry(from: Phone, uri: string, to: Phone): string {
  const dest = "mem://picked/" + randomUUID();
  to.files.set(dest, new MemoryRandomAccessFile(from.files.get(uri)!.bytes().slice()));
  return dest;
}

async function fileRecords(p: Phone, uri: string, accountId: string): Promise<ArchiveRecord[]> {
  const r = await BackupFileReader.open(p.files.get(uri)!, PASS, { accountId, deriveFn: fastKdf });
  const out: ArchiveRecord[] = [];
  for await (const x of r.records()) out.push(x);
  r.close();
  return out;
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "OK";
  } catch (e) {
    return e instanceof BackupError ? e.code : "OTHER:" + (e as Error).message;
  }
}

const texts = (p: Phone, conv: string) =>
  [...p.messageStore.messages.values()]
    .filter((m) => m.conversationId === conv)
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((m) => m.plaintext);

/** One account with a contact (verified, strict, device list), a 1:1 chat, a group with a signed chain. */
async function world() {
  const clock: Clock = { now: Date.now() };
  const me = user();
  const bobAcct = await fakeAccount(1);
  const carol = user();
  const usk = generateUsk();
  const a = phone({ userId: me.userId, usk, clock, signers: [me, carol] });
  // Contact trust: verified (cross-signed with our USK) and strict.
  const crossAt = clock.now - 1000;
  const trust: ContactTrust = {
    userId: bobAcct.userId,
    mikPublic: bobAcct.mik.publicKey,
    pinnedAt: clock.now - 5000,
    ackVersion: 1,
    crossSig: signContact(usk.seed, me.userId, bobAcct.userId, bobAcct.mik.publicKey, crossAt),
    crossSignedAt: crossAt,
    strict: true,
    mikChangedTo: null,
    legacyChecked: true,
  };
  await a.trustStore.save(trust);
  for (const s of bobAcct.chain) await a.deviceListStore.save(bobAcct.userId, s, clock.now);
  // 1:1 chat with bob.
  const conv = await chat(a, bobAcct.userId);
  const m1 = await msg(a, conv, { at: clock.now - 3000, text: "hello bob" });
  const m2 = await msg(a, conv, { at: clock.now - 2000, text: "hi there", direction: "outgoing", status: "sent" });
  await a.reactionStore.apply(m1.id, "👍", me.userId, "add");
  await a.ownSyncStore.markRead([{ messageId: m1.id, conversationId: conv, readAtMs: clock.now - 1500 }]);
  // A contact with no messages.
  const daveId = randomUUID();
  const emptyConv = await chat(a, daveId, "dave");
  // Group with a signed chain (me admin, carol member) and a quarantined ghost.
  const groupId = randomUUID();
  const b = chainBuilder(groupId);
  b.genesis(me, [carol]);
  await a.groupStore.upsertGroup({ id: groupId, encryptedMetadata: "meta", createdByUserId: me.userId, createdAt: clock.now - 9000, myRole: "admin", lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
  await a.groupStore.upsertMember({ groupId, userId: me.userId, username: "me", role: "admin", joinedAt: 1, leftAt: null, authState: "member", joinedEpoch: 1, pinnedMik: me.mik });
  await a.groupStore.upsertMember({ groupId, userId: carol.userId, username: "carol", role: "member", joinedAt: 1, leftAt: null, authState: "member", joinedEpoch: 1, pinnedMik: carol.mik });
  const ghost = randomUUID();
  await a.groupStore.upsertMember({ groupId, userId: ghost, username: "ghost", role: "member", joinedAt: 2, leftAt: null, authState: "quarantine", reviewState: "pending" });
  await a.groupStore.setMemberMik!(groupId, carol.userId, { mismatch: true });
  await a.groupStore.appendMembershipOps!(groupId, b.stored(1));
  const g1 = await msg(a, groupId, { at: clock.now - 2500, text: "group hello", senderUserId: carol.userId });
  // An alert.
  a.alerts.raise({ kind: "contact_device_added", key: "dev-add:" + bobAcct.userId + ":2", detail: "bob added a device", userId: bobAcct.userId, version: 2 });
  await a.alerts.flush();
  return { clock, me, bobAcct, carol, usk, a, conv, emptyConv, daveId, groupId, ghost, m1, m2, g1, trust, chain: b };
}

async function makeBackup(p: Phone, o: { mediaMode?: "all" | "recent" | "previews" } = {}) {
  return p.svc.create({ pin: PIN, passphrase: PASS, confirm: PASS, mediaMode: o.mediaMode ?? "all" });
}

describe("backup export", () => {
  it("writes chats, contacts, trust, device lists, membership chains, alerts and settings — and no disappearing content", async () => {
    const w = await world();
    // Disappearing: a running timer row, and a message sent while the chat's timer is on.
    const gone = await msg(w.a, w.conv, { at: w.clock.now - 1200, text: "secret disappearing text" });
    await w.a.disappearingStore.track({ messageId: gone.id, conversationId: w.conv, isGroup: false, direction: "incoming", ttlSec: 3600, expiresAtMs: w.clock.now + 3_600_000 });
    await w.a.reactionStore.apply(gone.id, "🔥", w.me.userId, "add");
    const timerConv = await chat(w.a, randomUUID(), "erin");
    await w.a.disappearingStore.setTimer(timerConv, { ttlSec: 86400, rev: 1, dev: "x", updatedAt: w.clock.now - 10_000 });
    await msg(w.a, timerConv, { at: w.clock.now - 20_000, text: "before the timer" });
    await msg(w.a, timerConv, { at: w.clock.now - 5_000, text: "sent while timer on" });
    const gGone = await msg(w.a, w.groupId, { at: w.clock.now - 1100, text: "group disappearing text" });
    await w.a.disappearingStore.track({ messageId: gGone.id, conversationId: w.groupId, isGroup: true, direction: "incoming", ttlSec: 60, expiresAtMs: w.clock.now + 60_000 });

    const res = await makeBackup(w.a);
    expect(res.counts.contacts).toBe(1);
    expect(res.counts.deviceLists).toBe(1);
    expect(res.counts.memberships).toBe(1);
    expect(res.counts.alerts).toBe(1);
    const recs = await fileRecords(w.a, res.uri, w.me.userId);
    const msgs = recs.filter((r) => r.k === "msg").map((r) => (r.k === "msg" ? r.v.text : ""));
    expect(msgs).toEqual(expect.arrayContaining(["hello bob", "hi there", "group hello", "before the timer"]));
    expect(msgs).not.toContain("secret disappearing text");
    expect(msgs).not.toContain("group disappearing text");
    expect(msgs).not.toContain("sent while timer on");
    const kinds = recs.map((r) => (r.k === "ext" ? decodeBackupRecord(r)?.t : r.k));
    for (const k of ["meta", "trust", "devlist", "membership", "alert", "settings", "conv", "group"]) expect(kinds).toContain(k);
    // The contact without messages and the timer setting are kept.
    const convs = recs.filter((r) => r.k === "conv").map((r) => (r.k === "conv" ? r.v : null));
    expect(convs.some((c) => c?.peer === w.daveId)).toBe(true);
    expect(convs.find((c) => c?.id === timerConv)?.timer?.ttlSec).toBe(86400);
    // Group members carry their quarantine / mismatch state.
    const g = recs.find((r) => r.k === "group");
    const members = g && g.k === "group" ? g.v.members : [];
    expect(members.find((m) => m.userId === w.ghost)?.auth).toBe("quarantine");
    expect(members.find((m) => m.userId === w.carol.userId)?.mm).toBe(true);
    // Never: our own identity keys / sessions — the only binary key material is contacts' public keys.
    const json = JSON.stringify(recs.filter((r) => r.k !== "attdata"));
    expect(json).not.toContain("seed");
    expect(json).not.toContain(Buffer.from(w.usk.seed).toString("base64"));
  });

  it("refuses weak, mismatched or PIN-equal passphrases, a fair one without confirmation, and a wrong PIN", async () => {
    const w = await world();
    const c = (passphrase: string, confirm = passphrase, extra: Partial<{ pin: string; acceptFair: boolean }> = {}) =>
      code(w.a.svc.create({ pin: extra.pin ?? PIN, passphrase, confirm, mediaMode: "previews", acceptFair: extra.acceptFair }));
    expect(await c("short")).toBe("WEAK_PASSPHRASE");
    expect(await c(PASS, PASS + "x")).toBe("WEAK_PASSPHRASE");
    expect(await c(PIN + PIN.slice(0, 4), undefined, { pin: PIN + PIN.slice(0, 4) })).toBe("WEAK_PASSPHRASE");
    expect(await c("sunflower garden kettle")).toBe("WEAK_PASSPHRASE");
    expect(await c("sunflower garden kettle", undefined, { acceptFair: true })).toBe("OK");
    expect(await c(PASS, PASS, { pin: "wrong-pin-123" })).toMatch(/AUTH_FAILED/);
  });
});

describe("backup restore on a fresh phone of the same account", () => {
  it("restores 1:1 and group history, contacts, trust, device lists, membership and alerts; the restored line shows in both kinds of chat", async () => {
    const w = await world();
    const res = await makeBackup(w.a);
    const b = phone({ userId: w.me.userId, usk: w.usk, clock: w.clock, signers: [w.me, w.carol] });
    const uri = carry(w.a, res.uri, b);
    const report = await b.svc.restore({ pin: PIN, passphrase: PASS, uri, restoreSettings: true, freshInstall: true });

    expect(report.messages).toBe(3);
    const conv = (await b.conversationStore.getByPeer(w.bobAcct.userId))!;
    expect(texts(b, conv.id)).toEqual(["hello bob", "hi there", RESTORED_LINE]);
    expect(texts(b, w.groupId)).toEqual(["group hello", RESTORED_LINE]);
    // System lines are local only and of kind "system".
    const lines = [...b.messageStore.messages.values()].filter((m) => m.plaintext === RESTORED_LINE);
    expect(lines.every((m) => m.kind === "system" && !m.serverEnvelopeId)).toBe(true);
    // Read state and reactions.
    const m1 = (await b.messageStore.getByClientId(w.m1.clientId))!;
    expect(await b.ownSyncStore.isRead(m1.id)).toBe(true);
    expect((await b.reactionStore.listForMessage(m1.id)).map((r) => r.emoji)).toEqual(["👍"]);
    // The contact without messages.
    expect(await b.conversationStore.getByPeer(w.daveId)).not.toBeNull();
    // Trust: pinned, still verified (same USK), strict kept.
    const t = (await b.trustStore.get(w.bobAcct.userId))!;
    expect(Buffer.from(t.mikPublic)).toEqual(Buffer.from(w.bobAcct.mik.publicKey));
    expect(t.crossSig).not.toBeNull();
    expect(t.strict).toBe(true);
    expect(report.verifiedKept).toBe(1);
    // Device lists re-verified and stored.
    expect((await b.deviceListStore.chain(w.bobAcct.userId)).length).toBe(w.bobAcct.chain.length);
    // Membership chain re-verified and stored; quarantine and identity mismatch kept.
    expect((await b.groupStore.listMembershipOps!(w.groupId)).length).toBe(1);
    const members = await b.groupStore.listMembers(w.groupId, false);
    expect(members.find((m) => m.userId === w.ghost)?.authState).toBe("quarantine");
    expect(members.find((m) => m.userId === w.carol.userId)?.mikMismatch).toBe(true);
    expect((await b.groupStore.listMembers(w.groupId, true)).map((m) => m.userId)).not.toContain(w.ghost);
    // Alerts and settings.
    expect(b.alerts.list().map((x) => x.kind)).toContain("contact_device_added");
    expect(b.settings.applied?.theme).toBe("ocean");
    // Journal emptied.
    expect((await b.store.getState()).restoreId).toBeNull();
  });

  it("verified contacts become 'was verified, verify again' when the account's signing key changed", async () => {
    const w = await world();
    const res = await makeBackup(w.a);
    const b = phone({ userId: w.me.userId, usk: generateUsk(), clock: w.clock, signers: [w.me, w.carol] });
    const report = await b.svc.restore({ pin: PIN, passphrase: PASS, uri: carry(w.a, res.uri, b), restoreSettings: false, freshInstall: true });
    const t = (await b.trustStore.get(w.bobAcct.userId))!;
    expect(t.crossSig).toBeNull();
    expect(t.strict).toBe(true);
    expect(report.verifyAgain).toEqual([w.bobAcct.userId]);
    expect(b.alerts.unseenFor(w.bobAcct.userId).map((x) => x.kind)).toContain("backup_verify_again");
    expect(b.settings.applied).toBeNull();
  });

  it("a membership chain that does not verify is not stored (the server's chain is used later)", async () => {
    const w = await world();
    const res = await makeBackup(w.a);
    // This phone cannot find the signer's key → the chain is skipped, the rest restores.
    const b = phone({ userId: w.me.userId, usk: w.usk, clock: w.clock, signers: [w.carol] });
    const report = await b.svc.restore({ pin: PIN, passphrase: PASS, uri: carry(w.a, res.uri, b), restoreSettings: false, freshInstall: true });
    expect(report.membershipsSkipped).toEqual([w.groupId]);
    expect((await b.groupStore.listMembershipOps!(w.groupId)).length).toBe(0);
    expect(texts(b, w.groupId)).toContain("group hello");
  });

  it("another account's backup is refused and nothing changes", async () => {
    const w = await world();
    const res = await makeBackup(w.a);
    const other = phone({ userId: randomUUID(), usk: generateUsk(), clock: w.clock });
    expect(await code(other.svc.restore({ pin: PIN, passphrase: PASS, uri: carry(w.a, res.uri, other), restoreSettings: true, freshInstall: true }))).toBe("WRONG_ACCOUNT");
    expect(other.messageStore.messages.size).toBe(0);
    expect(await other.trustStore.list()).toEqual([]);
    expect((await other.store.getState()).failedAttempts).toBe(0);
  });
});

describe("backup restore on an existing phone (merge, never downgrade)", () => {
  it("merges history, keeps a different local pin with a warning, only ever turns strict on, keeps local quarantine decisions", async () => {
    const w = await world();
    const res = await makeBackup(w.a);
    const b = phone({ userId: w.me.userId, usk: w.usk, clock: w.clock, signers: [w.me, w.carol] });
    // This phone already knows bob with ANOTHER identity, not strict.
    const otherMik = (await fakeAccount(1)).mik.publicKey;
    await b.trustStore.save({ ...w.trust, mikPublic: otherMik, crossSig: null, crossSignedAt: null, strict: false });
    // …and already has one of the messages (read state / reaction differ).
    const conv = await chat(b, w.bobAcct.userId);
    const local = await msg(b, conv, { at: w.m1.createdAt, text: "hello bob", clientId: w.m1.clientId });
    await b.reactionStore.apply(local.id, "❤️", "someone", "add");
    const report = await b.svc.restore({ pin: PIN, passphrase: PASS, uri: carry(w.a, res.uri, b), restoreSettings: false, freshInstall: false });

    const t = (await b.trustStore.get(w.bobAcct.userId))!;
    expect(Buffer.from(t.mikPublic)).toEqual(Buffer.from(otherMik)); // local pin kept
    expect(t.crossSig).toBeNull(); // the backup's verification was for another identity
    expect(report.identityConflicts).toEqual([w.bobAcct.userId]);
    expect(b.alerts.unseenFor(w.bobAcct.userId).map((x) => x.kind)).toContain("backup_identity_conflict");
    // Device lists are not taken for a contact whose pin differs.
    expect((await b.deviceListStore.chain(w.bobAcct.userId)).length).toBe(0);
    // Merge: one copy of the message, reactions unioned, read OR.
    expect(texts(b, conv)).toEqual(["hello bob", "hi there", RESTORED_LINE_EXISTING]);
    expect((await b.reactionStore.listForMessage(local.id)).map((r) => r.emoji).sort()).toEqual(["❤️", "👍"].sort());
    expect(await b.ownSyncStore.isRead(local.id)).toBe(true);
    expect(report.merged).toBe(1);
  });

  it("strict mode is switched on but never off; a verified local contact stays verified", async () => {
    const w = await world();
    await w.a.trustStore.save({ ...w.trust, strict: false, crossSig: null, crossSignedAt: null });
    const res = await makeBackup(w.a);
    const b = phone({ userId: w.me.userId, usk: w.usk, clock: w.clock });
    await b.trustStore.save({ ...w.trust, strict: true });
    await b.svc.restore({ pin: PIN, passphrase: PASS, uri: carry(w.a, res.uri, b), restoreSettings: false, freshInstall: false });
    const t = (await b.trustStore.get(w.bobAcct.userId))!;
    expect(t.strict).toBe(true);
    expect(t.crossSig).not.toBeNull();
  });

  it("a local member row that is still unverified becomes quarantined when the backup had it quarantined", async () => {
    const w = await world();
    const res = await makeBackup(w.a);
    const b = phone({ userId: w.me.userId, usk: w.usk, clock: w.clock, signers: [w.me, w.carol] });
    await b.groupStore.upsertGroup({ id: w.groupId, encryptedMetadata: "meta", createdByUserId: w.me.userId, createdAt: 1, myRole: "admin", lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
    await b.groupStore.upsertMember({ groupId: w.groupId, userId: w.ghost, username: "ghost", role: "member", joinedAt: 2, leftAt: null });
    await b.svc.restore({ pin: PIN, passphrase: PASS, uri: carry(w.a, res.uri, b), restoreSettings: false, freshInstall: false });
    const ghost = (await b.groupStore.listMembers(w.groupId, false)).find((m) => m.userId === w.ghost);
    expect(ghost?.authState).toBe("quarantine");
  });

  it("settings: security switches are never turned off by a restore", () => {
    expect(mergeToggles({ "group-unverified-block": true, "fast-mode": false }, { "group-unverified-block": false, "fast-mode": true })).toEqual({ "group-unverified-block": true, "fast-mode": true });
    expect(mergeToggles({ "group-unverified-block": false }, { "group-unverified-block": true })).toEqual({ "group-unverified-block": true });
  });
});

describe("all or nothing", () => {
  async function snapshot(p: Phone) {
    return {
      messages: p.messageStore.messages.size,
      convs: (await p.conversationStore.listAll()).length,
      groups: (await p.groupStore.listGroups()).length,
      trust: (await p.trustStore.list()).length,
      alerts: p.alerts.list().length,
      ops: (await p.groupStore.listMembershipOps!(randomUUID())).length,
    };
  }

  it("a failure in the middle of the import undoes everything the restore did", async () => {
    const w = await world();
    const res = await makeBackup(w.a);
    const b = phone({ userId: w.me.userId, usk: w.usk, clock: w.clock, signers: [w.me, w.carol] });
    const pre = await chat(b, randomUUID(), "existing");
    await msg(b, pre, { at: 1, text: "already here" });
    const before = await snapshot(b);
    // The alert restore (near the end) fails.
    b.alerts.restore = async () => {
      throw new Error("disk full");
    };
    expect(await code(b.svc.restore({ pin: PIN, passphrase: PASS, uri: carry(w.a, res.uri, b), restoreSettings: true, freshInstall: true }))).toMatch(/disk full/);
    expect(await snapshot(b)).toEqual(before);
    expect(texts(b, pre)).toEqual(["already here"]);
    expect(await b.trustStore.get(w.bobAcct.userId)).toBeNull();
    expect((await b.deviceListStore.chain(w.bobAcct.userId)).length).toBe(0);
    expect((await b.groupStore.listMembershipOps!(w.groupId)).length).toBe(0);
    expect(await b.groupStore.getGroup(w.groupId)).toBeNull();
    expect(b.settings.applied).toBeNull();
    expect((await b.store.getState()).restoreId).toBeNull();
  });

  it("a file that changes between the check and the import is refused and rolled back", async () => {
    const w = await world();
    const res = await makeBackup(w.a);
    const b = phone({ userId: w.me.userId, usk: w.usk, clock: w.clock, signers: [w.me, w.carol] });
    const uri = carry(w.a, res.uri, b);
    const good = b.files.get(uri)!;
    // Reads are honest during the first pass, then the last bytes change.
    let fullReads = 0;
    const evil = {
      get size() {
        return good.size;
      },
      read: async (o: number, l: number) => {
        const out = await good.read(o, l);
        if (o + l === good.size) fullReads++;
        if (fullReads >= 2 && o + l === good.size) out[out.length - 1] ^= 1;
        return out;
      },
      write: good.write.bind(good),
      close: async () => undefined,
    };
    b.deps.files.open = async () => evil;
    expect(await code(b.svc.restore({ pin: PIN, passphrase: PASS, uri, restoreSettings: false, freshInstall: true }))).toBe("CORRUPT");
    expect(b.messageStore.messages.size).toBe(0);
    expect(await b.trustStore.list()).toEqual([]);
    expect((await b.store.getState()).restoreId).toBeNull();
  });

  it("a restore interrupted by the app being killed is undone on the next start", async () => {
    const w = await world();
    const res = await makeBackup(w.a);
    const b = phone({ userId: w.me.userId, usk: w.usk, clock: w.clock, signers: [w.me, w.carol] });
    const uri = carry(w.a, res.uri, b);
    // Simulate the first part of pass 2, then "kill" (no finish, no endRestore).
    const reader = await BackupFileReader.open(b.files.get(uri)!, PASS, { accountId: w.me.userId, deriveFn: fastKdf });
    await b.store.beginRestore("rid-1", w.clock.now);
    const imp = new BackupImporter({ ...b.importDeps, ownUserId: w.me.userId, journal: (items) => b.store.addItems("rid-1", items) });
    let n = 0;
    for await (const r of reader.records()) {
      await imp.apply(r);
      if (++n > 12) break;
    }
    reader.close();
    expect((await b.trustStore.list()).length).toBe(1);
    expect(b.messageStore.messages.size).toBeGreaterThan(0);
    // Next start: a new service over the same stores.
    const again = new BackupService(b.deps);
    expect(await again.resumeOrRollback()).toBe(true);
    expect(b.messageStore.messages.size).toBe(0);
    expect(await b.trustStore.list()).toEqual([]);
    expect((await b.deviceListStore.chain(w.bobAcct.userId)).length).toBe(0);
    expect((await b.conversationStore.listAll()).filter((c) => c.peerUserId === w.bobAcct.userId)).toEqual([]);
    expect((await b.store.getState()).restoreId).toBeNull();
    // And a full restore afterwards works.
    await again.restore({ pin: PIN, passphrase: PASS, uri, restoreSettings: false, freshInstall: true });
    expect(texts(b, w.groupId)).toContain("group hello");
  });
});

describe("wrong passphrases and the shared history-job lock", () => {
  it("after 3 wrong passphrases the phone waits longer each time; a right one resets the count", async () => {
    const w = await world();
    const res = await makeBackup(w.a);
    const b = phone({ userId: w.me.userId, usk: w.usk, clock: w.clock });
    const uri = carry(w.a, res.uri, b);
    const tryWith = (passphrase: string) => code(b.svc.restore({ pin: PIN, passphrase, uri, restoreSettings: false, freshInstall: true }));
    expect(await tryWith("wrong one number 1")).toBe("WRONG_PASSPHRASE");
    expect(await tryWith("wrong one number 2")).toBe("WRONG_PASSPHRASE");
    expect(await tryWith("wrong one number 3")).toBe("WRONG_PASSPHRASE");
    expect(await tryWith(PASS)).toBe("RATE_LIMITED");
    expect(await b.svc.retryAt()).toBe(w.clock.now + attemptDelayMs(3));
    w.clock.now += attemptDelayMs(3) + 1;
    expect(await tryWith("wrong one number 4")).toBe("WRONG_PASSPHRASE");
    expect(await tryWith(PASS)).toBe("RATE_LIMITED");
    w.clock.now += attemptDelayMs(4) + 1;
    expect(await tryWith(PASS)).toBe("OK");
    expect((await b.store.getState()).failedAttempts).toBe(0);
    expect(attemptDelayMs(2)).toBe(0);
    expect(attemptDelayMs(50)).toBe(15 * 60 * 1000);
  });

  it("a running history transfer blocks a backup and a restore", async () => {
    const w = await world();
    w.a.setHistoryBusy(true);
    expect(await code(makeBackup(w.a))).toBe("BUSY");
    w.a.setHistoryBusy(false);
    // Hold the first backup in its preparing step (the sweep) to start a second one meanwhile.
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    w.a.deps.sweep = () => gate;
    const svc = new BackupService(w.a.deps);
    const p = svc.create({ pin: PIN, passphrase: PASS, confirm: PASS, mediaMode: "previews" });
    for (let i = 0; i < 200 && !svc.isBusy(); i++) await new Promise((r) => setTimeout(r, 0));
    expect(svc.isBusy()).toBe(true);
    expect(await code(svc.create({ pin: PIN, passphrase: PASS, confirm: PASS, mediaMode: "previews" }))).toBe("BUSY");
    expect(await code(svc.restore({ pin: PIN, passphrase: PASS, uri: "mem://none", restoreSettings: false, freshInstall: false }))).toBe("BUSY");
    release();
    await p;
    expect(svc.isBusy()).toBe(false);
    expect(w.a.svc.isBusy()).toBe(false);
  });

  it("a cancelled backup leaves no file behind", async () => {
    const w = await world();
    const off = w.a.svc.ui.subscribe((s) => {
      if (s.phase === "writing") w.a.svc.cancel();
    });
    const p = makeBackup(w.a);
    expect(await code(p)).toBe("CANCELLED");
    off();
    expect(w.a.files.size).toBe(0);
    expect(w.a.svc.ui.getState().phase).toBe("error");
  });
});
