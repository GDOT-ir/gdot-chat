/**
 * Single-flight for media transfers. A 3-second video was uploaded and downloaded twice at the
 * same time (the first upload of chunk 0 and a resume overlapped; auto-download and
 * resumeInterrupted both fetched the same chunks), which doubled the bytes sent through the
 * tunnel. A second caller for the same key now joins the transfer that is already running.
 */
import type { MediaTransferCtx } from "./types";

export function downloadFlightKey(attachmentId: string): string {
  return "dl:" + attachmentId;
}

/** Outgoing uploads are keyed by message id: the attachment id changes (local-… → server id, re-mint). */
export function uploadFlightKey(messageId: string): string {
  return "ul:" + messageId;
}

export function runSingleFlight<T>(
  ctx: MediaTransferCtx,
  key: string,
  start: () => Promise<T>,
): Promise<T> {
  const flights = ctx.transferFlights;
  if (!flights) return start();
  const existing = flights.get(key);
  if (existing) return existing as Promise<T>;
  let run: Promise<T>;
  try {
    run = start();
  } catch (e) {
    return Promise.reject(e);
  }
  const tracked: Promise<T> = run.finally(() => {
    // Only clear our own entry: lock may have cleared the map and a new run may have started.
    if (flights.get(key) === tracked) flights.delete(key);
  });
  // Joiners observe the rejection themselves; avoid an unhandled rejection on the tracking chain.
  tracked.catch(() => undefined);
  flights.set(key, tracked);
  return tracked;
}

export function joinFlight(ctx: MediaTransferCtx, key: string): Promise<unknown> | undefined {
  return ctx.transferFlights?.get(key);
}

