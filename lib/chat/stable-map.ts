/**
 * Map a list to derived objects while keeping each derived object's identity as long as its
 * inputs are identical (Object.is). A chat list re-derives its UI rows on every refresh; with
 * this, unchanged rows stay the same objects so memoized rows (and FlashList) skip them, and the
 * whole array is the same object when nothing changed at all.
 */
export type StableMapper<TIn, TOut> = (items: readonly TIn[]) => TOut[];

export function createStableMapper<TIn, TOut>(
  keyOf: (item: TIn) => string,
  inputsOf: (item: TIn) => readonly unknown[],
  build: (item: TIn) => TOut,
): StableMapper<TIn, TOut> {
  const contextual = createContextualStableMapper<TIn, undefined, TOut>(
    keyOf,
    (item) => inputsOf(item),
    (item) => build(item),
  );
  return (items) => contextual(items, undefined);
}

/**
 * Context-parameterized variant of createStableMapper for React Compiler-clean rendering:
 * callers pass per-render context (attachments, reactions, labels) explicitly as an argument
 * instead of mutating a ref during render.
 */
export type ContextualStableMapper<TIn, TCtx, TOut> = (
  items: readonly TIn[],
  ctx: TCtx,
) => TOut[];

export function createContextualStableMapper<TIn, TCtx, TOut>(
  keyOf: (item: TIn) => string,
  inputsOf: (item: TIn, ctx: TCtx) => readonly unknown[],
  build: (item: TIn, ctx: TCtx) => TOut,
): ContextualStableMapper<TIn, TCtx, TOut> {
  let cache = new Map<string, { inputs: readonly unknown[]; out: TOut }>();
  let last: TOut[] = [];
  return (items, ctx) => {
    const next = new Map<string, { inputs: readonly unknown[]; out: TOut }>();
    const outs: TOut[] = new Array(items.length);
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      const key = keyOf(item);
      const inputs = inputsOf(item, ctx);
      const prev = cache.get(key);
      const reuse =
        prev !== undefined &&
        prev.inputs.length === inputs.length &&
        prev.inputs.every((v, j) => Object.is(v, inputs[j]));
      const entry = reuse ? prev! : { inputs, out: build(item, ctx) };
      next.set(key, entry);
      outs[i] = entry.out;
    }
    cache = next;
    if (outs.length === last.length && outs.every((o, i) => o === last[i])) return last;
    last = outs;
    return outs;
  };
}
