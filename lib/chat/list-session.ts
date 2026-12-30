import { useEffect, useRef } from "react";

import { appLockStore } from "@/lib/session/app-lock-store";

/**
 * Session generation for list data shown on the tabs. Bumped on every app lock, so an async
 * read that started before the lock can never repopulate a list that was cleared by it.
 * Sign-out and account switches lock the app (or unmount the tabs), so they are covered too.
 */
let generation = 0;
const listeners = new Set<() => void>();
let wired = false;
let locked = false;

function wire(): void {
  if (wired) return;
  wired = true;
  appLockStore.onUnlock(() => {
    locked = false;
  });
  appLockStore.onLock(() => {
    locked = true;
    generation += 1;
    for (const fn of [...listeners]) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  });
}

export function getListSessionGeneration(): number {
  wire();
  return generation;
}

/** True between an app lock and the next unlock: list hooks must not load or show data. */
export function isListSessionLocked(): boolean {
  wire();
  return locked;
}

export function onListSessionReset(fn: () => void): () => void {
  wire();
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** Calls `onReset` whenever the app locks (clears displayed list data). */
export function useListSessionReset(onReset: () => void): void {
  const ref = useRef(onReset);
  useEffect(() => {
    ref.current = onReset;
  }, [onReset]);
  useEffect(() => onListSessionReset(() => ref.current()), []);
}
