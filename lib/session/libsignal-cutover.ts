import type { IDatabase } from "@/lib/db/database-types";
import type { ILibSignalSenderKeyStore } from "@/lib/db/libsignal-sender-key-store";
import type { ISessionStore } from "@/lib/db/session-store";

export const LIBSIGNAL_CUTOVER_VERSION = "0.4.0";

export interface LibSignalCutoverState {
  completed: boolean;
  showNotice: boolean;
}

export interface LibSignalCutoverPersistence {
  getState(): Promise<{ cutoverVersion: string; sessionsClearedAt: number; noticeDismissedAt: number | null } | null>;
  saveState(row: { cutoverVersion: string; sessionsClearedAt: number; noticeDismissedAt: number | null }): Promise<void>;
  dismissNotice(dismissedAt: number): Promise<void>;
  hasLegacySessionsOrSenderKeys(): Promise<boolean>;
  hasKyberPreKeys?(): Promise<boolean>;
  clearLegacySenderKeys(): Promise<void>;
}

export class SqlLibSignalCutoverPersistence implements LibSignalCutoverPersistence {
  constructor(private readonly db: IDatabase) {}

  async getState() {
    const row = await this.db.getFirst<{
      cutover_version: string;
      sessions_cleared_at: number;
      notice_dismissed_at: number | null;
    }>(
      `SELECT cutover_version, sessions_cleared_at, notice_dismissed_at
       FROM libsignal_migration_state WHERE id = 1`,
    );
    if (!row) return null;
    return {
      cutoverVersion: row.cutover_version,
      sessionsClearedAt: row.sessions_cleared_at,
      noticeDismissedAt: row.notice_dismissed_at,
    };
  }

  async saveState(row: { cutoverVersion: string; sessionsClearedAt: number; noticeDismissedAt: number | null }) {
    await this.db.run(
      `INSERT OR REPLACE INTO libsignal_migration_state
       (id, cutover_version, sessions_cleared_at, notice_dismissed_at)
       VALUES (1, ?, ?, ?)`,
      [row.cutoverVersion, row.sessionsClearedAt, row.noticeDismissedAt],
    );
  }

  async dismissNotice(dismissedAt: number) {
    await this.db.run(
      `UPDATE libsignal_migration_state SET notice_dismissed_at = ? WHERE id = 1`,
      [dismissedAt],
    );
  }

  async hasLegacySessionsOrSenderKeys(): Promise<boolean> {
    const s = await this.db.getFirst<{ c: number }>(`SELECT COUNT(*) AS c FROM signal_sessions`);
    if ((s?.c ?? 0) > 0) return true;
    const k = await this.db.getFirst<{ c: number }>(`SELECT COUNT(*) AS c FROM sender_keys`);
    return (k?.c ?? 0) > 0;
  }

  async hasKyberPreKeys(): Promise<boolean> {
    const k = await this.db.getFirst<{ c: number }>(`SELECT COUNT(*) AS c FROM crypto_kyber_prekeys`);
    return (k?.c ?? 0) > 0;
  }

  async clearLegacySenderKeys(): Promise<void> {
    await this.db.run(`DELETE FROM sender_keys`);
  }
}

export class InMemoryLibSignalCutoverPersistence implements LibSignalCutoverPersistence {
  row: { cutoverVersion: string; sessionsClearedAt: number; noticeDismissedAt: number | null } | null = null;
  legacyPresent = false;
  kyberPreKeysPresent = false;
  clearedLegacySenderKeys = false;

  async getState() {
    return this.row ? { ...this.row } : null;
  }
  async saveState(row: { cutoverVersion: string; sessionsClearedAt: number; noticeDismissedAt: number | null }) {
    this.row = { ...row };
  }
  async dismissNotice(dismissedAt: number) {
    if (this.row) this.row = { ...this.row, noticeDismissedAt: dismissedAt };
  }
  async hasLegacySessionsOrSenderKeys() {
    return this.legacyPresent;
  }
  async hasKyberPreKeys() {
    return this.kyberPreKeysPresent;
  }
  async clearLegacySenderKeys() {
    this.clearedLegacySenderKeys = true;
    this.legacyPresent = false;
  }
}

export interface LibSignalCutoverDeps {
  persistence: LibSignalCutoverPersistence;
  hasLocalIdentity: () => Promise<boolean>;
  sessionStore: ISessionStore;
  libSignalSenderKeyStore?: ILibSignalSenderKeyStore;
  clearCryptoCache?: () => void;
  replenishPreKeys: () => Promise<void>;
  clock?: () => number;
}

type Listener = () => void;

/**
 * Round 7 (v0.4.0) clean cutover service:
 *  - Runs once after upgrading to 0.4.0 when a local identity exists.
 *  - Drops protocol-v3 1:1 sessions and old v2 group sender keys once.
 *  - Generates and uploads Kyber-1024 PQXDH prekeys.
 *  - Shows a one-time dismissible notice explaining sessions were upgraded and safety numbers did not change.
 */
export class LibSignalCutoverService {
  private readonly clock: () => number;
  private state: LibSignalCutoverState = { completed: false, showNotice: false };
  private readonly listeners = new Set<Listener>();
  private running: Promise<{ ran: boolean; hadLegacy: boolean }> | null = null;

  constructor(private readonly deps: LibSignalCutoverDeps) {
    this.clock = deps.clock ?? (() => Date.now());
  }

  getSnapshot = (): LibSignalCutoverState => this.state;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private setState(next: LibSignalCutoverState): void {
    if (this.state.completed === next.completed && this.state.showNotice === next.showNotice) return;
    this.state = next;
    for (const l of this.listeners) l();
  }

  runIfNeeded(): Promise<{ ran: boolean; hadLegacy: boolean }> {
    if (this.running) return this.running;
    this.running = this.runIfNeededInner().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async runIfNeededInner(): Promise<{ ran: boolean; hadLegacy: boolean }> {
    const existing = await this.deps.persistence.getState();
    if (existing && existing.cutoverVersion === LIBSIGNAL_CUTOVER_VERSION) {
      this.setState({ completed: true, showNotice: existing.noticeDismissedAt === null });
      return { ran: false, hadLegacy: false };
    }
    if (!(await this.deps.hasLocalIdentity())) {
      return { ran: false, hadLegacy: false };
    }
    // A device that already has Kyber-1024 prekeys was provisioned on >= 0.4.0;
    // any sessions present are already libsignal v0.4.0 sessions and must NOT be wiped.
    if (this.deps.persistence.hasKyberPreKeys && (await this.deps.persistence.hasKyberPreKeys())) {
      const now = this.clock();
      await this.deps.persistence.saveState({
        cutoverVersion: LIBSIGNAL_CUTOVER_VERSION,
        sessionsClearedAt: now,
        noticeDismissedAt: now,
      });
      this.setState({ completed: true, showNotice: false });
      return { ran: false, hadLegacy: false };
    }
    const hadLegacy = await this.deps.persistence.hasLegacySessionsOrSenderKeys();
    if (this.deps.sessionStore.deleteAll) {
      await this.deps.sessionStore.deleteAll();
    }
    await this.deps.persistence.clearLegacySenderKeys();
    if (this.deps.libSignalSenderKeyStore) {
      await this.deps.libSignalSenderKeyStore.deleteAll();
    }
    this.deps.clearCryptoCache?.();
    // Persist cutover completion immediately after wiping legacy state so a
    // transient replenishPreKeys failure or force-kill cannot re-wipe v0.4.0
    // sessions on the next unlock.
    const now = this.clock();
    await this.deps.persistence.saveState({
      cutoverVersion: LIBSIGNAL_CUTOVER_VERSION,
      sessionsClearedAt: now,
      noticeDismissedAt: hadLegacy ? null : now,
    });
    this.setState({ completed: true, showNotice: hadLegacy });
    await this.deps.replenishPreKeys();
    return { ran: true, hadLegacy };
  }

  async dismissNotice(): Promise<void> {
    await this.deps.persistence.dismissNotice(this.clock());
    this.setState({ completed: true, showNotice: false });
  }
}
