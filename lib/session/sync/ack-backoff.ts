/**
 * Client-side backoff and deferred retry queue for POST /v1/messages/{id}/ack HTTP 429 responses.
 *
 * The server enforces per-device rate limiting on message-ack (SEC-42, currently 600/min).
 * During a large backlog catch-up, acking envelopes one by one can hit 429. This controller:
 *  - Honors Retry-After when supplied by ApiError(429).retryAfterMs.
 *  - Falls back to bounded exponential backoff (1s -> 60s) when Retry-After is absent.
 *  - Queues unacked envelope IDs and suppresses further ack requests until backoff expires.
 *  - Flushes queued acks cleanly on subsequent pulls, foreground resumes, or scheduled retry.
 *  - Never drops or throws out of ack(), so received messages stay stored and deduplicated.
 */
import { ApiError } from "@/lib/api/api-client";
import type { Clock } from "@/lib/session/inbound/constants";

const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;

export type AckBackoffDeps = {
  ack: (envelopeId: string) => Promise<void>;
  clock: Clock;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
};

export function isRateLimitError(err: unknown): err is ApiError {
  return err instanceof ApiError && err.status === 429;
}

export class AckBackoffController {
  private readonly pendingIds = new Set<string>();
  private backoffUntil = 0;
  private consecutiveRateLimits = 0;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushInFlight: Promise<void> | null = null;
  private stopped = false;

  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (handle: ReturnType<typeof setTimeout>) => void;

  constructor(private readonly deps: AckBackoffDeps) {
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle));
  }

  getBackoffUntil(): number {
    return this.backoffUntil;
  }

  pendingCount(): number {
    return this.pendingIds.size;
  }

  private nextDelayMs(err: ApiError): number {
    if (typeof err.retryAfterMs === "number" && Number.isFinite(err.retryAfterMs) && err.retryAfterMs >= 0) {
      return err.retryAfterMs;
    }
    const exp = Math.min(this.consecutiveRateLimits, 6);
    return Math.min(INITIAL_BACKOFF_MS * 2 ** exp, MAX_BACKOFF_MS);
  }

  private scheduleFlush(delayMs: number): void {
    if (this.stopped) return;
    if (this.flushTimer !== null) return;
    const waitMs = Math.max(0, delayMs);
    this.flushTimer = this.setTimer(() => {
      this.flushTimer = null;
      void this.flushDue();
    }, waitMs);
  }

  private recordRateLimit(envelopeId: string, err: ApiError): void {
    this.pendingIds.add(envelopeId);
    const delayMs = this.nextDelayMs(err);
    this.consecutiveRateLimits += 1;
    this.backoffUntil = Math.max(this.backoffUntil, this.deps.clock() + delayMs);
    this.scheduleFlush(this.backoffUntil - this.deps.clock());
  }

  async ack(envelopeId: string): Promise<void> {
    if (!envelopeId) return;
    const now = this.deps.clock();
    if (now < this.backoffUntil) {
      this.pendingIds.add(envelopeId);
      this.scheduleFlush(this.backoffUntil - now);
      return;
    }
    try {
      await this.deps.ack(envelopeId);
      this.pendingIds.delete(envelopeId);
      this.consecutiveRateLimits = 0;
    } catch (err) {
      if (isRateLimitError(err)) {
        this.recordRateLimit(envelopeId, err);
        return;
      }
      throw err;
    }
  }

  async flushDue(): Promise<void> {
    if (this.stopped || this.pendingIds.size === 0) return;
    const now = this.deps.clock();
    if (now < this.backoffUntil) {
      this.scheduleFlush(this.backoffUntil - now);
      return;
    }
    if (this.flushInFlight) return this.flushInFlight;

    this.flushInFlight = (async () => {
      const batch = [...this.pendingIds];
      for (const id of batch) {
        if (this.stopped) return;
        const currentNow = this.deps.clock();
        if (currentNow < this.backoffUntil) {
          this.scheduleFlush(this.backoffUntil - currentNow);
          return;
        }
        try {
          await this.deps.ack(id);
          this.pendingIds.delete(id);
          this.consecutiveRateLimits = 0;
        } catch (err) {
          if (isRateLimitError(err)) {
            this.recordRateLimit(id, err);
            return;
          }
          // Non-429 failure (e.g. offline): keep queued for a later retry without aborting the pull.
          return;
        }
      }
    })().finally(() => {
      this.flushInFlight = null;
    });

    return this.flushInFlight;
  }

  stop(): void {
    this.stopped = true;
    if (this.flushTimer !== null) {
      this.clearTimer(this.flushTimer);
      this.flushTimer = null;
    }
  }

  start(): void {
    this.stopped = false;
  }
}
