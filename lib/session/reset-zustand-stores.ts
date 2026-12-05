/** Minimal shape of a zustand store (optionally with the persist middleware). */
export type ResettableStore = {
  getState: () => unknown;
  getInitialState: () => unknown;
  setState: (state: never, replace: true) => void;
  persist?: { clearStorage: () => void | Promise<void> };
};

/**
 * Put each store back to its initial state and delete its persisted copy. Every store is
 * attempted; failures are collected and thrown together at the end.
 */
export async function resetZustandStores(stores: Iterable<ResettableStore>): Promise<void> {
  const errors: unknown[] = [];
  for (const store of stores) {
    try {
      store.setState(store.getInitialState() as never, true);
      // After setState: persist would otherwise write the initial state straight back.
      await store.persist?.clearStorage();
    } catch (e) {
      errors.push(e);
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, "store reset failed");
}
