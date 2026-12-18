/**
 * Phase 3 round 3 — encrypted backup file: create and restore.
 *
 * Create (Settings → Chat backup): app PIN → passphrase (rules in backup-passphrase) → disappearing
 * sweep → size / free-space check → the file is written to a temporary folder → share sheet or
 * kept in the app (backup-destinations).
 * Restore (after account recovery on a new phone, or Settings on an existing one): app PIN →
 * pick file → passphrase (local delay after repeated wrong tries) → pass 1 reads and verifies the
 * WHOLE file without changing anything → free-space check → pass 2 imports with a journal → on any
 * error everything the restore did is undone. An interrupted restore (app killed) is undone the
 * next time the app is unlocked (resumeOrRollback).
 * One chat-history job at a time: a backup / restore and a Round 1b transfer never run together.
 */
import { createStore } from "zustand/vanilla";

import { randomUUID } from "@/lib/crypto/random-id";
import type { IBackupStore } from "@/lib/db/backup-store";
import type { MediaMode } from "@/lib/history/history-protocol";
import type { RandomAccessFile } from "@/lib/media/random-access-file";

import { BackupError, BACKUP_FILE_EXT, type BackupKdfFn, type BackupKdfParams } from "./backup-crypto";
import { backupRecords, emptyCounts, estimateBackupBytes, type BackupExportCounts, type BackupExportDeps } from "./backup-exporter";
import { BackupFileReader, BackupFileWriter, readBackupHeader, type BackupSink } from "./backup-format";
import { BackupImporter, rollbackRestore, type BackupImportDeps, type RestoreReport } from "./backup-importer";
import { checkBackupPassphrase, passphrasesMatch } from "./backup-passphrase";
import { decodeBackupRecord, type BackupSettings } from "./backup-records";

/** Free space that must remain after a backup / restore. */
export const BACKUP_SPACE_MARGIN = 200 * 1024 * 1024;
/** Wrong passphrases allowed before a wait is required. */
export const BACKUP_FREE_ATTEMPTS = 3;
export const BACKUP_MAX_DELAY_MS = 15 * 60 * 1000;

/** How long to wait after this many wrong passphrases in a row (0 = no wait). */
export function attemptDelayMs(failures: number): number {
  if (failures < BACKUP_FREE_ATTEMPTS) return 0;
  return Math.min(BACKUP_MAX_DELAY_MS, 30_000 * 2 ** (failures - BACKUP_FREE_ATTEMPTS));
}

export type BackupPhase = "idle" | "preparing" | "writing" | "checking" | "restoring" | "rolling_back" | "done" | "error";
export type BackupUiState = {
  phase: BackupPhase;
  /** Messages handled so far in the current step. */
  messages: number;
  bytes: number;
  estimateBytes: number;
  error: string | null;
  errorCode: string | null;
  report: RestoreReport | null;
};

export type BackupTempFile = { uri: string; sink: BackupSink & { close(): Promise<void> } };

export type BackupFilesIo = {
  createTemp(name: string): Promise<BackupTempFile>;
  open(uri: string): Promise<RandomAccessFile>;
  deleteFile(uri: string): Promise<void>;
};

export type BackupServiceDeps = {
  store: IBackupStore;
  exportDeps: BackupExportDeps;
  importDeps: Omit<BackupImportDeps, "journal" | "ownUserId">;
  ownIdentity: () => Promise<{ userId: string; deviceId: string } | null>;
  /** Round 4: the server this phone's account is on (backups are bound to it). */
  serverBinding: () => { serverId: string | null; isDefault: boolean };
  /** The app PIN check (lockout, attempt limit and duress rules as an unlock). */
  confirmPin: (pin: string) => Promise<void>;
  /** Removes expired disappearing messages before a backup is written. */
  sweep?: (() => Promise<unknown>) | null;
  /** A Round 1b history transfer is running (shared lock). */
  historyBusy?: (() => Promise<boolean>) | null;
  files: BackupFilesIo;
  freeDiskBytes?: (() => Promise<number | null>) | null;
  /** Writes restored settings into the app's settings stores (after a successful restore). */
  applySettings?: ((s: BackupSettings) => void) | null;
  onRestored?: (() => void) | null;
  now: () => number;
  app: string;
  kdf?: BackupKdfParams;
  deriveFn?: BackupKdfFn;
};

export type CreateBackupInput = { pin: string; passphrase: string; confirm: string; mediaMode: MediaMode; acceptFair?: boolean };
export type CreateBackupResult = { uri: string; name: string; bytes: number; counts: BackupExportCounts };
export type RestoreBackupInput = { pin: string; passphrase: string; uri: string; restoreSettings: boolean; freshInstall: boolean };

const idle: BackupUiState = { phase: "idle", messages: 0, bytes: 0, estimateBytes: 0, error: null, errorCode: null, report: null };

function fileName(now: number): string {
  const d = new Date(now);
  const p = (n: number) => String(n).padStart(2, "0");
  return "gdot-backup-" + d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + "-" + p(d.getHours()) + p(d.getMinutes()) + "." + BACKUP_FILE_EXT;
}

export class BackupService {
  readonly ui = createStore<BackupUiState>(() => ({ ...idle }));
  private running = false;
  private cancelled = false;

  constructor(private readonly d: BackupServiceDeps) {}

  /** Last backup made on this phone (for the Settings screen). */
  async status(): Promise<{ lastBackupAt: number | null; lastBackupBytes: number | null }> {
    const st = await this.d.store.getState();
    return { lastBackupAt: st.lastBackupAt, lastBackupBytes: st.lastBackupBytes };
  }

  /** Used by the Round 1b transfer as its side of the shared lock. */
  isBusy(): boolean {
    return this.running;
  }

  resetUi(): void {
    if (!this.running) this.ui.setState({ ...idle });
  }

  cancel(): void {
    if (this.running) this.cancelled = true;
  }

  private async lock(): Promise<void> {
    if (this.running) throw new BackupError("BUSY", "A backup or restore is already running.");
    if (await this.d.historyBusy?.()) throw new BackupError("BUSY", "A chat-history transfer is running. Finish or cancel it first.");
    this.running = true;
    this.cancelled = false;
    try {
      const st = await this.d.store.getState();
      if (st.restoreId) await this.rollback(st.restoreId);
    } catch (e) {
      this.running = false;
      throw e;
    }
  }

  private fail(e: unknown): never {
    const code = e instanceof BackupError ? e.code : "UNKNOWN";
    const msg = e instanceof Error ? e.message : String(e);
    this.ui.setState({ phase: "error", error: msg, errorCode: code });
    throw e;
  }

  private async checkSpace(need: number): Promise<void> {
    const free = await (this.d.freeDiskBytes?.() ?? Promise.resolve(null)).catch(() => null);
    if (free != null && free < need + BACKUP_SPACE_MARGIN) {
      throw new BackupError("NO_SPACE", "Not enough free space on this phone. Free up some space and try again.");
    }
  }

  // ---------------- create ----------------

  async estimate(mediaMode: MediaMode): Promise<{ bytes: number; messages: number }> {
    return estimateBackupBytes(this.d.exportDeps, mediaMode, this.d.now());
  }

  async create(input: CreateBackupInput): Promise<CreateBackupResult> {
    if (!passphrasesMatch(input.passphrase, input.confirm)) throw new BackupError("WEAK_PASSPHRASE", "The two passphrases are not the same.");
    const check = checkBackupPassphrase(input.passphrase, { pin: input.pin });
    if (!check.ok) throw new BackupError("WEAK_PASSPHRASE", check.reason ?? "This passphrase is too weak.");
    if (check.strength === "fair" && !input.acceptFair) throw new BackupError("WEAK_PASSPHRASE", check.reason ?? "This passphrase is only fair.");
    await this.d.confirmPin(input.pin); // wrong PIN → throws (counted like an unlock)
    const own = await this.d.ownIdentity();
    if (!own) throw new BackupError("CORRUPT", "This phone is not set up yet.");
    await this.lock();
    let tmp: BackupTempFile | null = null;
    let writer: BackupFileWriter | null = null;
    try {
      this.ui.setState({ ...idle, phase: "preparing" });
      await (this.d.sweep?.() ?? Promise.resolve()).catch(() => undefined);
      const now = this.d.now();
      const est = await estimateBackupBytes(this.d.exportDeps, input.mediaMode, now);
      this.ui.setState({ estimateBytes: est.bytes });
      await this.checkSpace(est.bytes);
      const name = fileName(now);
      tmp = await this.d.files.createTemp(name);
      const server = this.d.serverBinding();
      if (!server.serverId) throw new BackupError("NO_SERVER_ID", "The app has not reached the server yet. Connect once, then make the backup.");
      writer = await BackupFileWriter.create({
        sink: tmp.sink,
        passphrase: input.passphrase,
        accountId: own.userId,
        serverId: server.serverId,
        app: this.d.app,
        now,
        kdf: this.d.kdf,
        deriveFn: this.d.deriveFn,
      });
      this.ui.setState({ phase: "writing" });
      const counts = emptyCounts();
      for await (const r of backupRecords(this.d.exportDeps, { accountId: own.userId, deviceId: own.deviceId, app: this.d.app, now, mediaMode: input.mediaMode, serverId: server.serverId }, counts)) {
        if (this.cancelled) throw new BackupError("CANCELLED", "Cancelled.");
        await writer.push(r);
        if (r.k === "msg") this.ui.setState({ messages: counts.messages, bytes: writer.bytesWritten });
      }
      const out = await writer.finish({ ...counts });
      writer = null;
      await tmp.sink.close();
      await this.d.store.recordBackup(now, out.bytes);
      const res = { uri: tmp.uri, name, bytes: out.bytes, counts };
      tmp = null;
      this.ui.setState({ phase: "done", messages: counts.messages, bytes: out.bytes });
      return res;
    } catch (e) {
      writer?.abort();
      if (tmp) {
        await tmp.sink.close().catch(() => undefined);
        await this.d.files.deleteFile(tmp.uri).catch(() => undefined);
      }
      return this.fail(e);
    } finally {
      this.running = false;
    }
  }

  // ---------------- restore ----------------

  /** When the next passphrase try is allowed (null = now). */
  async retryAt(): Promise<number | null> {
    const st = await this.d.store.getState();
    const wait = attemptDelayMs(st.failedAttempts);
    if (wait === 0 || st.lastFailedAt == null) return null;
    const at = st.lastFailedAt + wait;
    return at > this.d.now() ? at : null;
  }

  async restore(input: RestoreBackupInput): Promise<RestoreReport> {
    await this.d.confirmPin(input.pin);
    const own = await this.d.ownIdentity();
    if (!own) throw new BackupError("CORRUPT", "This phone is not set up yet.");
    const wait = await this.retryAt();
    if (wait) throw new BackupError("RATE_LIMITED", "Too many wrong passphrases. Try again later.", wait);
    const server = this.d.serverBinding();
    await this.lock();
    let file: RandomAccessFile | null = null;
    let reader: BackupFileReader | null = null;
    let restoreId: string | null = null;
    try {
      this.ui.setState({ ...idle, phase: "checking" });
      file = await this.d.files.open(input.uri);
      try {
        reader = await BackupFileReader.open(file, input.passphrase, { accountId: own.userId, server, deriveFn: this.d.deriveFn });
      } catch (e) {
        if (e instanceof BackupError && e.code === "WRONG_PASSPHRASE") {
          const n = await this.d.store.recordFailure(this.d.now());
          const w = attemptDelayMs(n);
          if (w > 0) throw new BackupError("WRONG_PASSPHRASE", "The passphrase is not correct. Wait a moment before trying again.", this.d.now() + w);
        }
        throw e;
      }
      await this.d.store.resetFailures();

      // Pass 1: authenticate everything, check the account inside, count what will be written.
      let mediaBytes = 0;
      let messages = 0;
      let metaOk = false;
      for await (const r of reader.records({ isCancelled: () => this.cancelled })) {
        if (r.k === "attdata") mediaBytes += r.bytes.length;
        else if (r.k === "msg") messages++;
        else if (r.k === "ext") {
          const b = decodeBackupRecord(r); // throws CORRUPT on a malformed record
          if (b?.t === "meta") {
            if (b.v.acct !== own.userId) throw new BackupError("WRONG_ACCOUNT", "This backup belongs to another account.");
            if (b.v.srv !== undefined && b.v.srv !== server.serverId) throw new BackupError("WRONG_SERVER", "This backup belongs to an account on another server.");
            metaOk = true;
          }
        }
        if (r.k === "msg" && messages % 200 === 0) this.ui.setState({ messages });
      }
      if (!metaOk) throw new BackupError("CORRUPT", "The backup does not say which account it belongs to.");
      this.ui.setState({ estimateBytes: mediaBytes });
      await this.checkSpace(mediaBytes + messages * 512);

      // Pass 2: import with the journal.
      restoreId = randomUUID();
      await this.d.store.beginRestore(restoreId, this.d.now());
      const rid = restoreId;
      const importer = new BackupImporter({ ...this.d.importDeps, ownUserId: own.userId, journal: (items) => this.d.store.addItems(rid, items) });
      this.ui.setState({ phase: "restoring", messages: 0 });
      let n = 0;
      for await (const r of reader.records({ isCancelled: () => this.cancelled })) {
        await importer.apply(r);
        if (r.k === "msg" && ++n % 50 === 0) this.ui.setState({ messages: n });
      }
      await importer.finish({ backupId: reader.info.header.id, freshInstall: input.freshInstall });
      await this.d.store.endRestore(restoreId);
      restoreId = null;
      const report = importer.report;
      if (input.restoreSettings && report.settings) {
        try {
          this.d.applySettings?.(report.settings);
        } catch {
          /* settings are best effort */
        }
      }
      this.d.onRestored?.();
      this.ui.setState({ phase: "done", messages: report.messages, report });
      return report;
    } catch (e) {
      if (restoreId) {
        this.ui.setState({ phase: "rolling_back" });
        await this.rollback(restoreId).catch(() => undefined);
      }
      return this.fail(e);
    } finally {
      reader?.close();
      await file?.close().catch(() => undefined);
      this.running = false;
    }
  }

  /** Read only the plaintext header (to show the date before asking for the passphrase). */
  async peek(uri: string): Promise<{ created: number; app: string }> {
    const f = await this.d.files.open(uri);
    try {
      const h = await readBackupHeader(f);
      return { created: h.header.created, app: h.header.app };
    } finally {
      await f.close().catch(() => undefined);
    }
  }

  private async rollback(restoreId: string): Promise<void> {
    const items = await this.d.store.listItems(restoreId);
    await rollbackRestore(this.d.importDeps, items);
    await this.d.store.endRestore(restoreId);
  }

  /** On unlock / start: a restore that did not finish is undone (all or nothing). */
  async resumeOrRollback(): Promise<boolean> {
    if (this.running) return false;
    const st = await this.d.store.getState();
    if (!st.restoreId) return false;
    this.running = true;
    try {
      await this.rollback(st.restoreId);
      return true;
    } finally {
      this.running = false;
    }
  }
}

/** Settings merge: security switches are never turned off by a restore. */
export const SECURITY_TOGGLES: readonly string[] = ["group-unverified-block", "intranet-local-backup-only"];

export function mergeToggles(local: Record<string, boolean>, backup: Record<string, boolean>): Record<string, boolean> {
  const out = { ...local };
  for (const [k, v] of Object.entries(backup)) {
    out[k] = SECURITY_TOGGLES.includes(k) ? v || local[k] === true : v;
  }
  return out;
}
