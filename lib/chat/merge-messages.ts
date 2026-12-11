import type { LocalMessage } from "@/lib/db/types";

/** Oldest-first by createdAt; stable id tie-break. FlashList v2 chat (bottom-anchored). */
export function sortMessagesOldestFirst(
  messages: LocalMessage[],
): LocalMessage[] {
  return [...messages].sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/** @deprecated alias — prefer sortMessagesOldestFirst */
export const sortMessagesNewestFirst = sortMessagesOldestFirst;

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Field-by-field equality of two message rows (fresh SQL rows are new objects every read). */
export function sameMessage(a: LocalMessage, b: LocalMessage): boolean {
  if (a === b) return true;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof LocalMessage>;
  for (const k of keys) {
    const x = a[k];
    const y = b[k];
    if (Object.is(x, y)) continue;
    if (x instanceof Uint8Array && y instanceof Uint8Array && sameBytes(x, y)) continue;
    return false;
  }
  return true;
}

export type MergeOptions = {
  /**
   * Existing rows newer than this createdAt that are missing from `incoming` were deleted
   * (disappearing / removed) and are dropped. `-Infinity` = `incoming` is the whole chat.
   * Omit to keep every existing row (older pages stay either way).
   */
  pruneNewerThan?: number;
};

/**
 * Merge a fresh newest page into an existing list.
 * Prefer the newer object for the same id (status / attachment updates), but keep the existing
 * object when nothing about the row changed, and return `existing` itself when the merged list is
 * identical — so React / FlashList skip rows (and whole renders) that did not change.
 * Result is oldest-first, deduped.
 */
export function mergeMessagesById(
  incoming: LocalMessage[],
  existing: LocalMessage[],
  opts?: MergeOptions,
): LocalMessage[] {
  const map = new Map<string, LocalMessage>();
  const prune = opts?.pruneNewerThan;
  const incomingIds = prune === undefined ? null : new Set(incoming.map((m) => m.id));
  for (const m of existing) {
    if (incomingIds && m.createdAt > prune! && !incomingIds.has(m.id)) continue;
    map.set(m.id, m);
  }
  for (const m of incoming) {
    const prev = map.get(m.id);
    map.set(m.id, prev && sameMessage(prev, m) ? prev : m);
  }
  const merged = sortMessagesOldestFirst([...map.values()]);
  if (merged.length === existing.length && merged.every((m, i) => m === existing[i])) {
    return existing;
  }
  return merged;
}

/**
 * Prepend an older page (created_at < oldest existing) without dupes.
 * `older` may arrive newest-first from SQL; we sort into oldest-first.
 */
export function appendOlderMessages(
  existing: LocalMessage[],
  older: LocalMessage[],
): LocalMessage[] {
  if (older.length === 0) return existing;
  const seen = new Set(existing.map((m) => m.id));
  const extra = older.filter((m) => !seen.has(m.id));
  if (extra.length === 0) return existing;
  return sortMessagesOldestFirst([...extra, ...existing]);
}
