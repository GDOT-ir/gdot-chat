/**
 * Identity alerts (Phase 1). Raised synchronously, kept in memory for the UI and — when a
 * persistence backend is given — written to the `identity_alerts` table (migrations 015 + 016) so
 * they survive restarts. Raising the same (kind, key) twice is a no-op. Alerts are always on;
 * strict mode only changes whether sending is blocked, never whether the user is told.
 */
import { randomBytes } from "@noble/hashes/utils";

import type { IDatabase } from "@/lib/db/database-types";

import { bytesToHex } from "./bytes";

export type IdentityAlertKind =
  /** Two signed KT heads that cannot both be true (split view / rewritten history). */
  | "kt_fork"
  /** The server sent a KT head that the pinned KT key did not sign. */
  | "kt_bad_signature"
  /** A device list is not in the KT log the server committed to. */
  | "kt_inclusion_failed"
  /** Round 6 Part 6b: KT head lacked a fresh witness quorum (M > 0). */
  | "kt_witness_quorum_failed"
  /** A contact added a device (alert always; strict mode also blocks it until acknowledged). */
  | "contact_device_added"
  /** A contact removed a device. */
  | "contact_device_removed"
  /** The server now presents a different master identity key for a contact: sending is blocked. */
  | "contact_mik_changed"
  /** A contact's owner rotated a device's identity key (MIK-signed): sending waits until accepted. */
  | "contact_identity_key_changed"
  /** A contact's device-list chain did not verify; the last verified devices stay in use. */
  | "contact_chain_invalid"
  /** A message came from a device that is not an active device in the sender's verified list. */
  | "unknown_sender_device"
  /** Round 9: a contact changed how new devices are approved (stricter = info, weaker = warning). */
  | "contact_policy_changed"
  /** Round 3: a restored backup pinned another identity for this contact than this phone has. */
  | "backup_identity_conflict"
  /** Round 3: the contact was verified in the backup, but that check could not be carried over. */
  | "backup_verify_again";

export const IDENTITY_ALERT_TITLES: Record<IdentityAlertKind, string> = {
  kt_fork: "transparency log fork",
  kt_bad_signature: "transparency log signature invalid",
  kt_inclusion_failed: "device list missing from transparency log",
  kt_witness_quorum_failed: "key log not confirmed by witnesses",
  contact_device_added: "new device",
  contact_device_removed: "device removed",
  contact_mik_changed: "identity changed",
  contact_identity_key_changed: "device key rotated by owner",
  contact_chain_invalid: "device list could not be verified",
  unknown_sender_device: "message from an unknown device",
  contact_policy_changed: "device approval rules changed",
  backup_identity_conflict: "identity differs from your backup",
  backup_verify_again: "was verified, verify again",
};

export type IdentityAlertSeverity = "info" | "warning" | "critical";

export type IdentityAlert = {
  id: string;
  kind: IdentityAlertKind;
  title: string;
  /** Dedupe key inside the kind (e.g. the two conflicting roots). */
  key: string;
  detail: string;
  createdAt: number;
  severity: IdentityAlertSeverity;
  /** The contact (or own account) the alert is about; empty for log-wide alerts. */
  userId?: string;
  /** Device-list version that caused it, when there is one. */
  version?: number;
  /** null / undefined until the user acknowledged it. */
  seenAt?: number | null;
  /** Who / what made us notice (peer user for gossip, "server" for direct fetches). */
  source?: { userId?: string; deviceId?: string; channel?: string };
};

export type IdentityAlertInput = Omit<IdentityAlert, "id" | "title" | "createdAt" | "severity" | "seenAt"> & {
  severity?: IdentityAlertSeverity;
};

export type IdentityAlertListener = (alert: IdentityAlert) => void;

/** Where alerts are kept between runs. */
export interface IdentityAlertPersistence {
  loadAll(): Promise<IdentityAlert[]>;
  insert(alert: IdentityAlert): Promise<void>;
  markSeen(ids: string[], at: number): Promise<void>;
  /** Round 3: undo alerts a rolled-back restore added. */
  delete?(ids: string[]): Promise<void>;
}

const DEFAULT_SEVERITY: Record<IdentityAlertKind, IdentityAlertSeverity> = {
  kt_fork: "critical",
  kt_bad_signature: "critical",
  kt_inclusion_failed: "critical",
  kt_witness_quorum_failed: "warning",
  contact_device_added: "warning",
  contact_device_removed: "info",
  contact_mik_changed: "critical",
  contact_identity_key_changed: "critical",
  contact_chain_invalid: "critical",
  unknown_sender_device: "warning",
  contact_policy_changed: "info",
  backup_identity_conflict: "critical",
  backup_verify_again: "info",
};

export class IdentityAlertStore {
  private readonly alerts: IdentityAlert[] = [];
  private readonly listeners = new Set<IdentityAlertListener>();
  private writes: Promise<unknown> = Promise.resolve();
  private hydrated: Promise<void> | null = null;

  constructor(
    private readonly clock: () => number = Date.now,
    private readonly persistence: IdentityAlertPersistence | null = null,
  ) {}

  /** Load persisted alerts once (idempotent). Alerts raised before this are kept. */
  hydrate(): Promise<void> {
    if (!this.persistence) return Promise.resolve();
    this.hydrated ??= this.persistence
      .loadAll()
      .then((rows) => {
        for (const r of rows) {
          if (!this.alerts.some((a) => a.kind === r.kind && a.key === r.key)) this.alerts.push(r);
        }
        this.alerts.sort((a, b) => a.createdAt - b.createdAt);
        this.emit(null);
      })
      .catch(() => {
        this.hydrated = null;
      });
    return this.hydrated;
  }

  /** Resolves once every write so far reached the persistence backend. */
  flush(): Promise<void> {
    return this.writes.then(() => undefined);
  }

  private queue(fn: () => Promise<void>) {
    this.writes = this.writes.then(fn).catch(() => undefined);
  }

  private emit(alert: IdentityAlert | null) {
    for (const l of [...this.listeners]) {
      try {
        l(alert as IdentityAlert);
      } catch {
        // A listener bug must never hide the alert from the others.
      }
    }
  }

  raise(input: IdentityAlertInput): IdentityAlert {
    const existing = this.alerts.find((a) => a.kind === input.kind && a.key === input.key);
    if (existing) return existing;
    const createdAt = this.clock();
    const alert: IdentityAlert = {
      ...input,
      id: `${input.kind}-${createdAt}-${bytesToHex(randomBytes(6))}`,
      title: IDENTITY_ALERT_TITLES[input.kind],
      severity: input.severity ?? DEFAULT_SEVERITY[input.kind],
      seenAt: null,
      createdAt,
    };
    this.alerts.push(alert);
    if (this.persistence) {
      const p = this.persistence;
      this.queue(() => p.insert(alert));
    }
    this.emit(alert);
    return alert;
  }

  /**
   * Round 3 restore: add alerts from a backup that this phone does not have yet (same kind + key
   * = same alert). Keeps their time and seen state. Returns the ids it added.
   */
  async restore(rows: IdentityAlert[]): Promise<string[]> {
    await this.hydrate();
    const added: IdentityAlert[] = [];
    for (const r of rows) {
      if (!KINDS.has(r.kind)) continue;
      if (this.alerts.some((a) => a.id === r.id || (a.kind === r.kind && a.key === r.key))) continue;
      const a: IdentityAlert = { ...r, title: IDENTITY_ALERT_TITLES[r.kind] };
      this.alerts.push(a);
      added.push(a);
    }
    if (added.length === 0) return [];
    this.alerts.sort((a, b) => a.createdAt - b.createdAt);
    if (this.persistence) {
      const p = this.persistence;
      for (const a of added) this.queue(() => p.insert(a));
      await this.flush();
    }
    this.emit(null);
    return added.map((a) => a.id);
  }

  /** Round 3: remove alerts by id (a rolled-back restore). */
  async remove(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const set = new Set(ids);
    for (let i = this.alerts.length - 1; i >= 0; i--) if (set.has(this.alerts[i]!.id)) this.alerts.splice(i, 1);
    if (this.persistence?.delete) {
      const p = this.persistence;
      this.queue(() => p.delete!(ids));
      await this.flush();
    }
    this.emit(null);
  }

  list(kind?: IdentityAlertKind): IdentityAlert[] {
    return this.alerts.filter((a) => !kind || a.kind === kind);
  }

  /** Alerts about one user the user has not acknowledged yet, newest first. */
  unseenFor(userId: string): IdentityAlert[] {
    return this.alerts.filter((a) => a.userId === userId && !a.seenAt).reverse();
  }

  forUser(userId: string): IdentityAlert[] {
    return this.alerts.filter((a) => a.userId === userId).reverse();
  }

  /** Acknowledge every alert about `userId` (optionally only some kinds). Returns how many. */
  markSeenFor(userId: string, kinds?: IdentityAlertKind[]): number {
    const at = this.clock();
    const hit = this.alerts.filter((a) => a.userId === userId && !a.seenAt && (!kinds || kinds.includes(a.kind)));
    for (const a of hit) a.seenAt = at;
    if (hit.length && this.persistence) {
      const p = this.persistence;
      const ids = hit.map((a) => a.id);
      this.queue(() => p.markSeen(ids, at));
    }
    if (hit.length) this.emit(null);
    return hit.length;
  }

  /**
   * Listener gets each new alert; it is also called with `null` when existing alerts changed
   * (hydrated / acknowledged) so a UI can simply re-read.
   */
  subscribe(listener: IdentityAlertListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

type AlertRow = {
  id: string;
  user_id: string;
  kind: string;
  version: number | null;
  created_at: number;
  seen_at: number | null;
  alert_key: string;
  detail: string;
  severity: string;
  source_json: string | null;
};

const KINDS = new Set(Object.keys(IDENTITY_ALERT_TITLES));

/** `identity_alerts` table (SQLCipher). */
export class SqlIdentityAlertPersistence implements IdentityAlertPersistence {
  constructor(private readonly db: IDatabase) {}

  async loadAll(): Promise<IdentityAlert[]> {
    const rows = await this.db.getAll<AlertRow>(
      `SELECT id, user_id, kind, version, created_at, seen_at, alert_key, detail, severity, source_json
       FROM identity_alerts ORDER BY created_at ASC`,
    );
    const out: IdentityAlert[] = [];
    for (const r of rows) {
      if (!KINDS.has(r.kind)) continue;
      const kind = r.kind as IdentityAlertKind;
      let source: IdentityAlert["source"];
      try {
        source = r.source_json ? (JSON.parse(r.source_json) as IdentityAlert["source"]) : undefined;
      } catch {
        source = undefined;
      }
      out.push({
        id: r.id,
        kind,
        title: IDENTITY_ALERT_TITLES[kind],
        key: r.alert_key,
        detail: r.detail,
        createdAt: r.created_at,
        severity: (["info", "warning", "critical"].includes(r.severity) ? r.severity : "info") as IdentityAlertSeverity,
        userId: r.user_id || undefined,
        version: r.version ?? undefined,
        seenAt: r.seen_at,
        source,
      });
    }
    return out;
  }

  async insert(a: IdentityAlert): Promise<void> {
    await this.db.run(
      `INSERT OR IGNORE INTO identity_alerts (id, user_id, kind, version, created_at, seen_at, alert_key, detail, severity, source_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        a.id,
        a.userId ?? "",
        a.kind,
        a.version ?? null,
        a.createdAt,
        a.seenAt ?? null,
        a.key,
        a.detail,
        a.severity,
        a.source ? JSON.stringify(a.source) : null,
      ],
    );
  }

  async delete(ids: string[]): Promise<void> {
    for (const id of ids) await this.db.run(`DELETE FROM identity_alerts WHERE id = ?`, [id]);
  }

  async markSeen(ids: string[], at: number): Promise<void> {
    for (const id of ids) await this.db.run(`UPDATE identity_alerts SET seen_at = ? WHERE id = ?`, [at, id]);
  }
}

/** In-memory twin (tests / harness): survives "restarts" of the IdentityAlertStore that uses it. */
export class MemoryIdentityAlertPersistence implements IdentityAlertPersistence {
  readonly rows = new Map<string, IdentityAlert>();
  async loadAll(): Promise<IdentityAlert[]> {
    return [...this.rows.values()].map((a) => ({ ...a })).sort((a, b) => a.createdAt - b.createdAt);
  }
  async insert(a: IdentityAlert): Promise<void> {
    if ([...this.rows.values()].some((x) => x.kind === a.kind && x.key === a.key)) return;
    this.rows.set(a.id, { ...a });
  }
  async delete(ids: string[]): Promise<void> {
    for (const id of ids) this.rows.delete(id);
  }
  async markSeen(ids: string[], at: number): Promise<void> {
    for (const id of ids) {
      const r = this.rows.get(id);
      if (r) r.seenAt = at;
    }
  }
}
