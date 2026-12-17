/**
 * Phase 3 round 3 — persistence for the encrypted backup (migration 024): last backup time, the
 * wrong-passphrase counter, and the restore journal (every row a restore created or changed, in
 * order, so it can be undone all-or-nothing — also after the app was killed mid-restore).
 */
import type { IDatabase } from "./database-types";

export type BackupJournalItem = { kind: string; id: string; extra?: string };

export type BackupStateRow = {
  lastBackupAt: number | null;
  lastBackupBytes: number | null;
  failedAttempts: number;
  lastFailedAt: number | null;
  restoreId: string | null;
  restoreStartedAt: number | null;
};

export interface IBackupStore {
  getState(): Promise<BackupStateRow>;
  recordBackup(at: number, bytes: number): Promise<void>;
  /** Returns the new number of consecutive wrong passphrases. */
  recordFailure(at: number): Promise<number>;
  resetFailures(): Promise<void>;
  beginRestore(restoreId: string, at: number): Promise<void>;
  /** Forget the running restore and its journal (after it finished or was rolled back). */
  endRestore(restoreId: string): Promise<void>;
  addItems(restoreId: string, items: BackupJournalItem[]): Promise<void>;
  listItems(restoreId: string): Promise<BackupJournalItem[]>;
}

const EMPTY: BackupStateRow = {
  lastBackupAt: null,
  lastBackupBytes: null,
  failedAttempts: 0,
  lastFailedAt: null,
  restoreId: null,
  restoreStartedAt: null,
};

type Row = {
  last_backup_at: number | null;
  last_backup_bytes: number | null;
  failed_attempts: number;
  last_failed_at: number | null;
  restore_id: string | null;
  restore_started_at: number | null;
};

export class BackupStore implements IBackupStore {
  constructor(private readonly db: IDatabase) {}

  private async ensure() {
    await this.db.run(`INSERT OR IGNORE INTO backup_state (id, failed_attempts) VALUES (1, 0)`);
  }

  async getState(): Promise<BackupStateRow> {
    const r = await this.db.getFirst<Row>(
      `SELECT last_backup_at, last_backup_bytes, failed_attempts, last_failed_at, restore_id, restore_started_at FROM backup_state WHERE id = 1`,
    );
    if (!r) return { ...EMPTY };
    return {
      lastBackupAt: r.last_backup_at,
      lastBackupBytes: r.last_backup_bytes,
      failedAttempts: r.failed_attempts ?? 0,
      lastFailedAt: r.last_failed_at,
      restoreId: r.restore_id,
      restoreStartedAt: r.restore_started_at,
    };
  }

  async recordBackup(at: number, bytes: number): Promise<void> {
    await this.ensure();
    await this.db.run(`UPDATE backup_state SET last_backup_at = ?, last_backup_bytes = ? WHERE id = 1`, [at, bytes]);
  }

  async recordFailure(at: number): Promise<number> {
    await this.ensure();
    await this.db.run(`UPDATE backup_state SET failed_attempts = failed_attempts + 1, last_failed_at = ? WHERE id = 1`, [at]);
    return (await this.getState()).failedAttempts;
  }

  async resetFailures(): Promise<void> {
    await this.ensure();
    await this.db.run(`UPDATE backup_state SET failed_attempts = 0, last_failed_at = NULL WHERE id = 1`);
  }

  async beginRestore(restoreId: string, at: number): Promise<void> {
    await this.ensure();
    await this.db.run(`UPDATE backup_state SET restore_id = ?, restore_phase = 'importing', restore_started_at = ? WHERE id = 1`, [restoreId, at]);
  }

  async endRestore(restoreId: string): Promise<void> {
    await this.db.withTransaction(async () => {
      await this.db.run(`DELETE FROM backup_restore_items WHERE restore_id = ?`, [restoreId]);
      await this.db.run(`UPDATE backup_state SET restore_id = NULL, restore_phase = NULL, restore_started_at = NULL WHERE id = 1 AND restore_id = ?`, [restoreId]);
    });
  }

  async addItems(restoreId: string, items: BackupJournalItem[]): Promise<void> {
    if (items.length === 0) return;
    await this.db.withTransaction(async () => {
      const r = await this.db.getFirst<{ n: number | null }>(`SELECT MAX(seq) AS n FROM backup_restore_items WHERE restore_id = ?`, [restoreId]);
      let seq = (r?.n ?? 0) + 1;
      for (const it of items) {
        await this.db.run(`INSERT INTO backup_restore_items (restore_id, seq, kind, item_id, extra) VALUES (?,?,?,?,?)`, [
          restoreId,
          seq++,
          it.kind,
          it.id,
          it.extra ?? null,
        ]);
      }
    });
  }

  async listItems(restoreId: string): Promise<BackupJournalItem[]> {
    const rows = await this.db.getAll<{ kind: string; item_id: string; extra: string | null }>(
      `SELECT kind, item_id, extra FROM backup_restore_items WHERE restore_id = ? ORDER BY seq ASC`,
      [restoreId],
    );
    return rows.map((r) => (r.extra == null ? { kind: r.kind, id: r.item_id } : { kind: r.kind, id: r.item_id, extra: r.extra }));
  }
}

export class MemoryBackupStore implements IBackupStore {
  state: BackupStateRow = { ...EMPTY };
  readonly items = new Map<string, BackupJournalItem[]>();

  async getState(): Promise<BackupStateRow> {
    return { ...this.state };
  }
  async recordBackup(at: number, bytes: number): Promise<void> {
    this.state.lastBackupAt = at;
    this.state.lastBackupBytes = bytes;
  }
  async recordFailure(at: number): Promise<number> {
    this.state.failedAttempts++;
    this.state.lastFailedAt = at;
    return this.state.failedAttempts;
  }
  async resetFailures(): Promise<void> {
    this.state.failedAttempts = 0;
    this.state.lastFailedAt = null;
  }
  async beginRestore(restoreId: string, at: number): Promise<void> {
    this.state.restoreId = restoreId;
    this.state.restoreStartedAt = at;
  }
  async endRestore(restoreId: string): Promise<void> {
    this.items.delete(restoreId);
    if (this.state.restoreId === restoreId) {
      this.state.restoreId = null;
      this.state.restoreStartedAt = null;
    }
  }
  async addItems(restoreId: string, items: BackupJournalItem[]): Promise<void> {
    const cur = this.items.get(restoreId) ?? [];
    cur.push(...items.map((i) => ({ ...i })));
    this.items.set(restoreId, cur);
  }
  async listItems(restoreId: string): Promise<BackupJournalItem[]> {
    return (this.items.get(restoreId) ?? []).map((i) => ({ ...i }));
  }
}
