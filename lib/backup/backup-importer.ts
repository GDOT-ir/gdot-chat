/**
 * Phase 3 round 3 — writes a backup's records into this phone (second pass, after the whole file
 * already verified once). Merge, never overwrite; never make anything less safe:
 *  - history: the Round 1b importer (same clientMessageId → merged; read state OR, reactions union,
 *    the earlier expiry; tombstoned messages skipped);
 *  - contact trust: a pinned identity is restored only when this phone has none; a different pin
 *    keeps this phone's and raises an alert; "verified" is kept only when its cross-signature
 *    verifies with this account's current USK, otherwise the contact shows "was verified, verify
 *    again"; strict mode is only ever switched on; the acknowledged version is never changed on an
 *    existing contact;
 *  - device lists: only when this phone has none for the contact, and only if the whole chain
 *    verifies against the pinned identity;
 *  - group membership: only when this phone has no chain for the group, and only if it verifies with
 *    the Round 2 checks (the server's chain must then extend it, or the usual warning shows);
 *    quarantine and identity-mismatch flags are never cleared;
 *  - alerts: added when this phone does not have them.
 * Every change is written to the restore journal BEFORE it is made (history rows right after), so
 * rollbackRestore can undo all of it.
 */
import { randomUUID } from "@/lib/crypto/random-id";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import type { GroupMembershipOp } from "@/lib/api/groups-api";
import type { BackupJournalItem } from "@/lib/db/backup-store";
import type { LocalMessage } from "@/lib/db/types";
import type { ArchiveRecord } from "@/lib/history/history-archive";
import { HistoryImporter, rollbackImport, type HistoryImportDeps, type ImportItem, type ImportItemKind } from "@/lib/history/history-importer";
import { bytesEqual } from "@/lib/identity/bytes";
import { decodeSignedDeviceList } from "@/lib/identity/codec";
import { checkContactSig } from "@/lib/identity/contact-verification";
import type { ContactTrust, IContactTrustStore } from "@/lib/identity/contact-trust-store";
import { deriveDeviceListState } from "@/lib/identity/device-list";
import type { IDeviceListStore } from "@/lib/identity/device-list-store";
import { verifyMembershipChain, type SignerKeyLookup } from "@/lib/identity/group-membership-verify";
import type { IdentityAlert, IdentityAlertInput } from "@/lib/identity/identity-alerts";
import type { SignedDeviceList } from "@/lib/identity/types";

import { decodeBackupRecord, type BackupMeta, type BackupSettings } from "./backup-records";

export const RESTORED_LINE = "Chat history restored from a backup. New messages use a new secure session.";
export const RESTORED_LINE_EXISTING = "Chat history restored from a backup.";

export type BackupAlerts = {
  list(): IdentityAlert[];
  restore(rows: IdentityAlert[]): Promise<string[]>;
  remove(ids: string[]): Promise<void>;
  raise(input: IdentityAlertInput): IdentityAlert;
  flush?(): Promise<void>;
};

export type BackupImportDeps = HistoryImportDeps & {
  trustStore: IContactTrustStore;
  deviceListStore: IDeviceListStore;
  alerts?: BackupAlerts | null;
  ownUserId: string;
  /** This account's current USK public key (null when this phone does not have it yet). */
  ownUskPublic: () => Promise<Uint8Array | null>;
  /** Round 2 signer lookup for membership statements; null → membership chains are not restored. */
  membershipSignerKey?: (() => SignerKeyLookup) | null;
  /** Restore journal (written before each change). */
  journal: (items: BackupJournalItem[]) => Promise<void>;
};

export type RestoreReport = {
  meta: BackupMeta | null;
  messages: number;
  merged: number;
  skipped: number;
  media: number;
  contactsRestored: number;
  identityConflicts: string[];
  verifiedKept: number;
  verifyAgain: string[];
  deviceLists: number;
  memberships: number;
  membershipsSkipped: string[];
  alerts: number;
  settings: BackupSettings | null;
  chats: number;
};

function asOps(groupId: string, ops: { epoch: number; body: Uint8Array; signature: Uint8Array; signerUserId: string; signerDeviceId: string }[]): GroupMembershipOp[] {
  void groupId;
  return ops.map((o) => ({ epoch: o.epoch, bodyBase64: bytesToBase64(o.body), signatureBase64: bytesToBase64(o.signature), signerUserId: o.signerUserId, signerDeviceId: o.signerDeviceId }));
}

export class BackupImporter {
  readonly report: RestoreReport = {
    meta: null,
    messages: 0,
    merged: 0,
    skipped: 0,
    media: 0,
    contactsRestored: 0,
    identityConflicts: [],
    verifiedKept: 0,
    verifyAgain: [],
    deviceLists: 0,
    memberships: 0,
    membershipsSkipped: [],
    alerts: 0,
    settings: null,
    chats: 0,
  };
  private readonly history: HistoryImporter;
  private readonly pendingAlerts: IdentityAlert[] = [];
  private uskPublic: Uint8Array | null | undefined;

  constructor(private readonly d: BackupImportDeps) {
    this.history = new HistoryImporter({
      ...d,
      // History rows are logged right after they are written (Round 1b rule).
      record: async (items: ImportItem[]) => d.journal(items.map((i) => ({ kind: i.kind, id: i.id, ...(i.extra !== undefined ? { extra: i.extra } : {}) }))),
    });
  }

  async apply(r: ArchiveRecord): Promise<void> {
    const b = decodeBackupRecord(r);
    if (!b) {
      if (r.k !== "ext") await this.history.apply(r);
      return;
    }
    switch (b.t) {
      case "meta":
        this.report.meta = b.v;
        return;
      case "trust":
        return this.applyTrust(b.v);
      case "devlist":
        return this.applyDeviceLists(b.v.userId, b.v.lists);
      case "membership":
        return this.applyMembership(b.v.groupId, b.v.ops);
      case "alert":
        this.pendingAlerts.push(b.v);
        return;
      case "settings":
        this.report.settings = b.v;
        return;
    }
  }

  private async usk(): Promise<Uint8Array | null> {
    if (this.uskPublic === undefined) this.uskPublic = await this.d.ownUskPublic().catch(() => null);
    return this.uskPublic;
  }

  private async sigValid(t: ContactTrust, mik: Uint8Array): Promise<boolean> {
    if (!t.crossSig || t.crossSignedAt == null) return false;
    const usk = await this.usk();
    if (!usk) return false;
    try {
      return checkContactSig(usk, this.d.ownUserId, t.userId, mik, t.crossSignedAt, t.crossSig);
    } catch {
      return false;
    }
  }

  private async raise(input: IdentityAlertInput): Promise<void> {
    if (!this.d.alerts) return;
    const existed = this.d.alerts.list().some((a) => a.kind === input.kind && a.key === input.key);
    const a = this.d.alerts.raise(input);
    // Alert rows are undone by id; the id is only known after raise, so it is logged right after.
    if (!existed) await this.d.journal([{ kind: "alert", id: a.id }]);
  }

  private async applyTrust(t: ContactTrust): Promise<void> {
    if (t.userId === this.d.ownUserId) return;
    const local = await this.d.trustStore.get(t.userId);
    if (!local) {
      const verified = await this.sigValid(t, t.mikPublic);
      const row: ContactTrust = {
        ...t,
        crossSig: verified ? t.crossSig : null,
        crossSignedAt: verified ? t.crossSignedAt : null,
      };
      await this.d.journal([{ kind: "trust", id: t.userId }]);
      await this.d.trustStore.save(row);
      this.report.contactsRestored++;
      if (verified) this.report.verifiedKept++;
      else if (t.crossSig) {
        this.report.verifyAgain.push(t.userId);
        await this.raise({ kind: "backup_verify_again", key: "backup-verify:" + t.userId, detail: "This contact was verified before the backup was restored. Verify the safety number again.", userId: t.userId });
      }
      return;
    }
    if (!bytesEqual(local.mikPublic, t.mikPublic)) {
      // Never replace a pin. Warn instead.
      this.report.identityConflicts.push(t.userId);
      await this.raise({
        kind: "backup_identity_conflict",
        key: "backup-conflict:" + t.userId + ":" + bytesToBase64(t.mikPublic).slice(0, 16),
        detail: "The identity pinned on this phone differs from the one in the restored backup. This phone's identity was kept.",
        userId: t.userId,
      });
      return;
    }
    let next: ContactTrust | null = null;
    if (t.strict && !local.strict) {
      await this.d.journal([{ kind: "trust_strict", id: t.userId }]);
      next = { ...(next ?? local), strict: true };
    }
    if (!local.crossSig && t.crossSig) {
      if (await this.sigValid(t, local.mikPublic)) {
        await this.d.journal([{ kind: "trust_sig", id: t.userId }]);
        next = { ...(next ?? local), crossSig: t.crossSig, crossSignedAt: t.crossSignedAt };
        this.report.verifiedKept++;
      } else {
        this.report.verifyAgain.push(t.userId);
        await this.raise({ kind: "backup_verify_again", key: "backup-verify:" + t.userId, detail: "This contact was verified before the backup was restored. Verify the safety number again.", userId: t.userId });
      }
    }
    if (next) await this.d.trustStore.save(next);
  }

  private async applyDeviceLists(userId: string, wires: Uint8Array[]): Promise<void> {
    if (userId === this.d.ownUserId) return;
    if ((await this.d.deviceListStore.chain(userId)).length > 0) return; // this phone's chain wins
    const trust = await this.d.trustStore.get(userId);
    if (!trust) return;
    let chain: SignedDeviceList[];
    try {
      chain = wires.map((w) => decodeSignedDeviceList(w));
    } catch {
      return;
    }
    if (chain.some((s, i) => s.list.accountId !== userId || s.list.version !== i + 1)) return;
    const st = deriveDeviceListState(chain, { now: this.d.now, pinnedMik: trust.mikPublic });
    if (!st.ok) return;
    await this.d.journal([{ kind: "devlist", id: userId }]);
    const now = this.d.now();
    for (const s of chain) await this.d.deviceListStore.save(userId, s, now);
    this.report.deviceLists++;
  }

  private async applyMembership(groupId: string, ops: { epoch: number; body: Uint8Array; signature: Uint8Array; signerUserId: string; signerDeviceId: string }[]): Promise<void> {
    const gs = this.d.groupStore;
    if (!gs.listMembershipOps || !gs.appendMembershipOps || !this.d.membershipSignerKey) {
      this.report.membershipsSkipped.push(groupId);
      return;
    }
    if ((await gs.listMembershipOps(groupId)).length > 0) return; // this phone's chain wins
    let v;
    try {
      v = await verifyMembershipChain({ groupId, stored: [], served: asOps(groupId, ops), signerKey: this.d.membershipSignerKey() });
    } catch {
      this.report.membershipsSkipped.push(groupId);
      return;
    }
    if (!v.ok || v.appended.length === 0) {
      this.report.membershipsSkipped.push(groupId);
      return;
    }
    await this.d.journal([{ kind: "gmops", id: groupId }]);
    await gs.appendMembershipOps(groupId, v.appended);
    this.report.memberships++;
  }

  /** Close the stream: contacts without messages, alerts, the "restored" line, previews. */
  async finish(o: { backupId: string; freshInstall: boolean }): Promise<void> {
    await this.history.ensureConversations();
    if (this.d.alerts && this.pendingAlerts.length > 0) {
      const have = this.d.alerts.list();
      const fresh = this.pendingAlerts.filter((a) => !have.some((h) => h.id === a.id || (h.kind === a.kind && h.key === a.key)));
      const unique = fresh.filter((a, i) => fresh.findIndex((x) => x.id === a.id || (x.kind === a.kind && x.key === a.key)) === i);
      if (unique.length > 0) {
        await this.d.journal(unique.map((a) => ({ kind: "alert", id: a.id })));
        this.report.alerts = (await this.d.alerts.restore(unique)).length;
      }
    }
    await this.d.alerts?.flush?.();
    // The line shows on this phone only; nothing is sent to contacts.
    const text = o.freshInstall ? RESTORED_LINE : RESTORED_LINE_EXISTING;
    const now = this.d.now();
    for (const [conversationId, isGroup] of this.history.touched) {
      const cid = "backup-restored:" + o.backupId + ":" + conversationId;
      if (await this.d.messageStore.getByClientId(cid)) continue;
      const m: LocalMessage = {
        id: randomUUID(),
        clientId: cid,
        conversationId,
        direction: "outgoing",
        kind: "system",
        plaintext: text,
        status: "delivered",
        senderDeviceId: "system",
        createdAt: now,
      };
      await this.d.messageStore.insert(m);
      await this.d.journal([{ kind: "msg", id: m.id, extra: JSON.stringify({ g: isGroup ? conversationId : null, cid }) }]);
    }
    await this.history.finish();
    const s = this.history.stats;
    this.report.messages = s.messages;
    this.report.merged = s.merged;
    this.report.skipped = s.skipped;
    this.report.media = s.media;
    this.report.chats = this.history.touched.size;
  }
}

const HISTORY_KINDS: readonly string[] = ["msg", "att", "conv", "group", "member", "member_auth", "member_mik"];

/** Undo everything a restore journaled (newest first for the backup-only kinds). */
export async function rollbackRestore(d: Pick<BackupImportDeps, Exclude<keyof BackupImportDeps, "journal" | "ownUskPublic" | "ownUserId" | "membershipSignerKey">>, items: BackupJournalItem[]): Promise<void> {
  const rev = [...items].reverse();
  const alertIds = rev.filter((i) => i.kind === "alert").map((i) => i.id);
  if (alertIds.length > 0) await d.alerts?.remove(alertIds).catch(() => undefined);
  for (const it of rev) {
    switch (it.kind) {
      case "gmops":
        await d.groupStore.deleteMembershipOps?.(it.id).catch(() => undefined);
        break;
      case "devlist":
        await d.deviceListStore.clear(it.id).catch(() => undefined);
        break;
      case "trust":
        await d.trustStore.delete(it.id).catch(() => undefined);
        break;
      case "trust_strict": {
        const t = await d.trustStore.get(it.id);
        if (t) await d.trustStore.save({ ...t, strict: false });
        break;
      }
      case "trust_sig": {
        const t = await d.trustStore.get(it.id);
        if (t) await d.trustStore.save({ ...t, crossSig: null, crossSignedAt: null });
        break;
      }
      default:
        break;
    }
  }
  const hist = items.filter((i) => HISTORY_KINDS.includes(i.kind)).map((i) => ({ kind: i.kind as ImportItemKind, id: i.id, ...(i.extra !== undefined ? { extra: i.extra } : {}) }));
  await rollbackImport(d, hist);
}
