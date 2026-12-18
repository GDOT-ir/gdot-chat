/**
 * Phase 3 round 3 — what goes into a backup file, in this order:
 *   meta (account, time) → contact trust (pinned identity, verified, strict, acknowledged version)
 *   → each contact's verified device-list chain → chat history (Round 1b exporter with the backup
 *   options: no disappearing content, empty 1:1 chats kept, group member security state) → each
 *   group's verified signed-membership chain → security alerts → settings.
 *
 * Never in a backup: sessions, prekeys, sender keys, identity / MIK / USK / DSK keys, the recovery
 * code, the app PIN, lock / duress settings, tokens, tombstones, quarantined envelopes, drafts,
 * the outbox, history-transfer state, caches, and anything with a disappearing timer.
 */
import { encodeSignedDeviceList } from "@/lib/identity/codec";
import type { IContactTrustStore } from "@/lib/identity/contact-trust-store";
import type { IDeviceListStore } from "@/lib/identity/device-list-store";
import type { IdentityAlert } from "@/lib/identity/identity-alerts";
import type { IGroupStore } from "@/lib/db/group-store";
import type { ArchiveRecord } from "@/lib/history/history-archive";
import { estimateHistoryBytes, exportHistory, type HistoryExportDeps } from "@/lib/history/history-exporter";
import type { MediaMode } from "@/lib/history/history-protocol";

import { encodeBackupRecord, type BackupSettings } from "./backup-records";

export type BackupExportDeps = HistoryExportDeps & {
  groupStore: HistoryExportDeps["groupStore"] & Pick<IGroupStore, "listMembershipOps">;
  trustStore: Pick<IContactTrustStore, "list">;
  deviceListStore: Pick<IDeviceListStore, "chain">;
  alerts?: { list(): IdentityAlert[]; hydrate?(): Promise<void> } | null;
  settings?: (() => BackupSettings | null) | null;
};

export type BackupExportOptions = { accountId: string; deviceId: string; app: string; now: number; mediaMode: MediaMode; serverId?: string };

export type BackupExportCounts = {
  messages: number;
  media: number;
  chats: number;
  groups: number;
  contacts: number;
  deviceLists: number;
  memberships: number;
  alerts: number;
};

const BACKUP_HISTORY_OPTS = { skipDisappearing: true, includeEmptyChats: true, memberDetails: true } as const;

/** Every record of a backup, in file order. Counts are filled in as it goes. */
export async function* backupRecords(d: BackupExportDeps, o: BackupExportOptions, counts: BackupExportCounts): AsyncGenerator<ArchiveRecord> {
  yield encodeBackupRecord({ t: "meta", v: { acct: o.accountId, dev: o.deviceId, at: o.now, app: o.app, ...(o.serverId ? { srv: o.serverId } : {}) } });

  const trust = (await d.trustStore.list()).filter((t) => t.userId !== o.accountId);
  for (const t of trust) {
    counts.contacts++;
    yield encodeBackupRecord({ t: "trust", v: t });
  }
  for (const t of trust) {
    const chain = await d.deviceListStore.chain(t.userId);
    if (chain.length === 0) continue;
    counts.deviceLists++;
    yield encodeBackupRecord({
      t: "devlist",
      v: { userId: t.userId, lists: chain.map((c) => encodeSignedDeviceList(c.signed.body, c.signed.signer, c.signed.sigs)) },
    });
  }

  for await (const it of exportHistory(d, { mediaMode: o.mediaMode, now: o.now, backup: BACKUP_HISTORY_OPTS })) {
    if (!("record" in it)) continue;
    const r = it.record;
    if (r.k === "msg") counts.messages++;
    else if (r.k === "att" && r.v.data) counts.media++;
    else if (r.k === "conv") counts.chats++;
    else if (r.k === "group") counts.groups++;
    yield r;
  }

  for (const g of await d.groupStore.listGroups()) {
    const ops = (await d.groupStore.listMembershipOps?.(g.id)) ?? [];
    if (ops.length === 0) continue;
    counts.memberships++;
    yield encodeBackupRecord({ t: "membership", v: { groupId: g.id, ops } });
  }

  if (d.alerts) {
    await d.alerts.hydrate?.();
    for (const a of d.alerts.list()) {
      counts.alerts++;
      yield encodeBackupRecord({ t: "alert", v: a });
    }
  }

  const s = d.settings?.() ?? null;
  if (s) yield encodeBackupRecord({ t: "settings", v: s });
}

export function emptyCounts(): BackupExportCounts {
  return { messages: 0, media: 0, chats: 0, groups: 0, contacts: 0, deviceLists: 0, memberships: 0, alerts: 0 };
}

/** Rough size of the file (texts + chosen media), for the free-space check and the UI. */
export async function estimateBackupBytes(d: BackupExportDeps, mediaMode: MediaMode, now: number): Promise<{ bytes: number; messages: number }> {
  const h = await estimateHistoryBytes(d, mediaMode, now);
  return { bytes: h.bytes + 64 * 1024, messages: h.messages };
}
