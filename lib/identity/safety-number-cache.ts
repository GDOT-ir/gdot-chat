/**
 * Bounded in-memory cache of computed safety-number halves, keyed by public identity key and
 * user id. Never persisted; cleared synchronously whenever the app locks.
 */
const MAX_ENTRIES = 256;
const cache = new Map<string, string>();

export function cachedSafetyDigits(key: string, compute: () => string, store: boolean): string {
  const hit = cache.get(key);
  if (hit !== undefined) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const value = compute();
  if (store) {
    cache.set(key, value);
    if (cache.size > MAX_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  }
  return value;
}

export function clearSafetyNumberCache(): void {
  cache.clear();
}
