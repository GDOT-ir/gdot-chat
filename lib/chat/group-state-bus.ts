/** Lightweight pub/sub for E2EE group title / member profile / KT state updates. */
type Listener = (groupId: string) => void;

const listeners = new Set<Listener>();

export function onGroupStateChanged(fn: Listener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function emitGroupStateChanged(groupId: string): void {
  for (const fn of [...listeners]) {
    try {
      fn(groupId);
    } catch {
      // ignore listener errors
    }
  }
}
