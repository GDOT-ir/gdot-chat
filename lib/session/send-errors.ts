/**
 * Optimistic send (chat screens): the composer is cleared as soon as a send is queued. A send
 * that failed BEFORE anything was stored (send guard, too long, unknown chat) has no bubble to
 * show for it, so the screen puts the text back. These helpers tell the two failures apart.
 * Kept free of heavy imports so screens can use it without pulling in the sync stack.
 */
const notQueued = new WeakSet<object>();

/** Mark `e` as "nothing was stored for this send" and return it (same object when possible). */
export function markSendNotQueued(e: unknown): unknown {
  if (e !== null && (typeof e === "object" || typeof e === "function")) {
    notQueued.add(e as object);
    return e;
  }
  const wrapped = new Error(typeof e === "string" ? e : "Message could not be sent.");
  notQueued.add(wrapped);
  return wrapped;
}

/** True when the failed send left no local row (the draft should be restored). */
export function isSendNotQueued(e: unknown): boolean {
  return e !== null && typeof e === "object" && notQueued.has(e as object);
}
