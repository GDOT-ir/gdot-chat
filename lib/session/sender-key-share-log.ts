/**
 * Phase 2 round 0 (BUG-08): what this device already did for a group's sender keys, so opening
 * the app only does the missing part instead of re-sending every key to every member device.
 *
 * Per (this device, group): the id of OUR current sender key and the member devices it was
 * successfully posted to, plus when we last asked each member device for ITS key. No secret
 * (device ids, a key id and timestamps only). A new key id starts a fresh "shared with" set.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";

import { activeNames } from "@/lib/servers/active-profile";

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
}

type Entry = { k: number | null; d: string[]; r: Record<string, number> };
type KeyValue = { getItem(k: string): Promise<string | null>; setItem(k: string, v: string): Promise<void> };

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

/** Key/value backed log (AsyncStorage in the app, a Map in tests). Writes per entry are serialized. */
export function keyValueSenderKeyShareLog(storage: KeyValue = AsyncStorage): SenderKeyShareLog {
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
export function memorySenderKeyShareLog(): SenderKeyShareLog & { store: Map<string, string> } {
  const store = new Map<string, string>();
  const log = keyValueSenderKeyShareLog({
    getItem: async (k) => store.get(k) ?? null,
    setItem: async (k, v) => void store.set(k, v),
  });
  return Object.assign(log, { store });
}
