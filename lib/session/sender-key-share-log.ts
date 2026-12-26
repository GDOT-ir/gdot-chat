/**
 * Phase 2 round 0 (BUG-08) / SEC-69: what this device already did for a group's sender keys,
 * so opening the app only does the missing part instead of re-sending every key to every
 * member device.
 *
 * Stored inside the encrypted per-account SQLCipher database (migration 039) so contact
 * device identifiers (userId|deviceId) are never written to plaintext AsyncStorage and
 * are wiped automatically on sign-out, profile wipe, and duress.
 */
import type { IDatabase } from "@/lib/db/database-types";
import { activeNames } from "@/lib/servers/active-profile";

/** Legacy AsyncStorage key prefix (pre SEC-69), kept only for stale-key cleanup. */
export const SENDER_KEY_SHARE_LOG_PREFIX = activeNames().asyncPrefix("gdot.sk.share.");

/** Device ref inside the log: `${userId}|${deviceId}` (lower case). */
export function shareLogDeviceRef(userId: string, deviceId: string): string {
  return `${userId}|${deviceId}`.toLowerCase();
}

export interface SenderKeyShareLog {
  /** Member devices our sender key `keyId` was already posted to. */
  sharedWith(localDeviceId: string, groupId: string, keyId: number): Promise<Set<string>>;
  recordShared(localDeviceId: string, groupId: string, keyId: number, refs: string[]): Promise<void>;
  /** When we last asked each member device for its key (ms epoch). */
  requestedAt(localDeviceId: string, groupId: string): Promise<Map<string, number>>;
  recordRequested(localDeviceId: string, groupId: string, refs: string[], at: number): Promise<void>;
  /** Wipe all stored share-log entries (optional for legacy in-memory mocks). */
  clear?(): Promise<void>;
}

type Entry = { k: number | null; d: string[]; r: Record<string, number> };
type KeyValue = { getItem(k: string): Promise<string | null>; setItem(k: string, v: string): Promise<void> };

function parseArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function parseMap(raw: string | null | undefined): Record<string, number> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    const out: Record<string, number> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (typeof val === "number") out[k] = val;
    }
    return out;
  } catch {
    return {};
  }
}

function parse(raw: string | null): Entry {
  if (!raw) return { k: null, d: [], r: {} };
  try {
    const v = JSON.parse(raw) as Partial<Entry>;
    return {
      k: typeof v.k === "number" ? v.k : null,
      d: Array.isArray(v.d) ? v.d.filter((x): x is string => typeof x === "string") : [],
      r: v.r && typeof v.r === "object" ? (v.r as Record<string, number>) : {},
    };
  } catch {
    return { k: null, d: [], r: {} };
  }
}

type ShareLogRow = {
  key_id: number | null;
  shared_refs_json: string;
  requested_at_json: string;
};

/**
 * SQLCipher-backed sender-key share log (SEC-69).
 * Writes per (localDeviceId, groupId) are serialized.
 */
export function sqlCipherSenderKeyShareLog(db: IDatabase): SenderKeyShareLog & { clear(): Promise<void> } {
  const chains = new Map<string, Promise<unknown>>();
  const rowKey = (dev: string, groupId: string) =>
    [dev.toLowerCase(), groupId.toLowerCase()] as const;
  const mapKey = (dev: string, groupId: string) =>
    `${dev.toLowerCase()}|${groupId.toLowerCase()}`;

  const readRow = async (dev: string, groupId: string): Promise<Entry> => {
    const [d, g] = rowKey(dev, groupId);
    const row = await db.getFirst<ShareLogRow>(
      "SELECT key_id, shared_refs_json, requested_at_json FROM sender_key_share_log WHERE local_device_id = ? AND group_id = ?",
      [d, g],
    );
    if (!row) return { k: null, d: [], r: {} };
    return {
      k: typeof row.key_id === "number" ? row.key_id : null,
      d: parseArray(row.shared_refs_json),
      r: parseMap(row.requested_at_json),
    };
  };

  const update = (dev: string, groupId: string, fn: (e: Entry) => Entry): Promise<void> => {
    const mk = mapKey(dev, groupId);
    const [d, g] = rowKey(dev, groupId);
    const next = (chains.get(mk) ?? Promise.resolve())
      .catch(() => undefined)
      .then(async () => {
        const cur = await readRow(d, g);
        const nxt = fn(cur);
        await db.run(
          `INSERT INTO sender_key_share_log (local_device_id, group_id, key_id, shared_refs_json, requested_at_json)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(local_device_id, group_id) DO UPDATE SET
             key_id = excluded.key_id,
             shared_refs_json = excluded.shared_refs_json,
             requested_at_json = excluded.requested_at_json`,
          [d, g, nxt.k, JSON.stringify(nxt.d), JSON.stringify(nxt.r)],
        );
      });
    chains.set(mk, next);
    return next;
  };

  return {
    async sharedWith(dev, groupId, keyId) {
      const e = await readRow(dev, groupId);
      return new Set(e.k === keyId ? e.d : []);
    },
    recordShared(dev, groupId, keyId, refs) {
      return update(dev, groupId, (e) => {
        const base = e.k === keyId ? e.d : [];
        return { k: keyId, d: [...new Set([...base, ...refs.map((r) => r.toLowerCase())])], r: e.r };
      });
    },
    async requestedAt(dev, groupId) {
      return new Map(Object.entries((await readRow(dev, groupId)).r));
    },
    recordRequested(dev, groupId, refs, at) {
      return update(dev, groupId, (e) => {
        const r = { ...e.r };
        for (const ref of refs) r[ref.toLowerCase()] = at;
        return { ...e, r };
      });
    },
    async clear() {
      chains.clear();
      await db.run("DELETE FROM sender_key_share_log");
    },
  };
}

/** Key/value backed log for tests only (no AsyncStorage default since SEC-69). Writes per entry are serialized. */
export function keyValueSenderKeyShareLog(storage: KeyValue): SenderKeyShareLog {
  const chains = new Map<string, Promise<unknown>>();
  const keyOf = (dev: string, groupId: string) => `${SENDER_KEY_SHARE_LOG_PREFIX}${dev}.${groupId}`.toLowerCase();
  const read = async (dev: string, groupId: string) => parse(await storage.getItem(keyOf(dev, groupId)));
  const update = (dev: string, groupId: string, fn: (e: Entry) => Entry): Promise<void> => {
    const key = keyOf(dev, groupId);
    const next = (chains.get(key) ?? Promise.resolve())
      .catch(() => undefined)
      .then(async () => {
        const e = parse(await storage.getItem(key));
        await storage.setItem(key, JSON.stringify(fn(e)));
      });
    chains.set(key, next);
    return next;
  };
  return {
    async sharedWith(dev, groupId, keyId) {
      const e = await read(dev, groupId);
      return new Set(e.k === keyId ? e.d : []);
    },
    recordShared(dev, groupId, keyId, refs) {
      return update(dev, groupId, (e) => {
        const base = e.k === keyId ? e.d : [];
        return { k: keyId, d: [...new Set([...base, ...refs.map((r) => r.toLowerCase())])], r: e.r };
      });
    },
    async requestedAt(dev, groupId) {
      return new Map(Object.entries((await read(dev, groupId)).r));
    },
    recordRequested(dev, groupId, refs, at) {
      return update(dev, groupId, (e) => {
        const r = { ...e.r };
        for (const ref of refs) r[ref.toLowerCase()] = at;
        return { ...e, r };
      });
    },
  };
}

/** In-memory log (tests). */
export function memorySenderKeyShareLog(): SenderKeyShareLog & { store: Map<string, string>; clear(): Promise<void> } {
  const store = new Map<string, string>();
  const log = keyValueSenderKeyShareLog({
    getItem: async (k) => store.get(k) ?? null,
    setItem: async (k, v) => void store.set(k, v),
  });
  return Object.assign(log, {
    store,
    async clear() {
      store.clear();
    },
  });
}
