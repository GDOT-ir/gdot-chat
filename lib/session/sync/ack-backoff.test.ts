import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiClient, ApiError, parseRetryAfterMs } from "@/lib/api/api-client";
import { httpFetch } from "@/lib/api/http-fetch";
import { appLockStore } from "@/lib/session/app-lock-store";
import { MemoryAuthStore } from "@/lib/session/memory-auth-store";

import { AckBackoffController } from "./ack-backoff";
import { SyncFetchAndAck } from "./fetch-and-ack";

vi.mock("@/lib/api/http-fetch", () => ({ httpFetch: vi.fn() }));
vi.mock("@/lib/config", () => ({ API_BASE_URL: "http://default.test/v1" }));

const fetchMock = vi.mocked(httpFetch);

function fakeClock(start = 10_000) {
  let now = start;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("parseRetryAfterMs & ApiClient Retry-After capture", () => {
  beforeEach(() => fetchMock.mockReset());

  it("parses delta-seconds, decimal seconds, zero, HTTP-date, and rejects invalid values", () => {
    expect(parseRetryAfterMs("5")).toBe(5_000);
    expect(parseRetryAfterMs("1.5")).toBe(1_500);
    expect(parseRetryAfterMs("0")).toBe(0);
    expect(parseRetryAfterMs("9999")).toBe(300_000);
    const future = new Date(100_000).toUTCString();
    expect(parseRetryAfterMs(future, 90_000)).toBe(10_000);
    expect(parseRetryAfterMs("-2")).toBeUndefined();
    expect(parseRetryAfterMs("not-a-date")).toBeUndefined();
    expect(parseRetryAfterMs(null)).toBeUndefined();
  });

  it("captures Retry-After on HTTP 429 into ApiError.retryAfterMs", async () => {
    const store = new MemoryAuthStore();
    await store.setTokens({
      accessToken: "a.tok",
      refreshToken: "r.tok",
      accessTokenExpiresAt: new Date(Date.now() + 900_000).toISOString(),
      userId: crypto.randomUUID(),
      deviceId: crypto.randomUUID(),
    });
    fetchMock.mockResolvedValueOnce({
      status: 429,
      statusText: "Too Many Requests",
      getHeader: (name: string) => (name.toLowerCase() === "retry-after" ? "7" : null),
      text: async () => "Rate limited",
      bytes: async () => new Uint8Array(),
    } as never);

    const client = new ApiClient(store);
    const err = await client.post("/messages/abc/ack").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(429);
    expect((err as ApiError).retryAfterMs).toBe(7_000);
  });
});

describe("AckBackoffController & SyncFetchAndAck 429 handling", () => {
  it("honors Retry-After, queues further acks during backoff, and flushes once elapsed", async () => {
    const clock = fakeClock();
    const calls: string[] = [];
    let failNext = true;
    const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];

    const controller = new AckBackoffController({
      ack: async (id) => {
        calls.push(id);
        if (failNext) {
          failNext = false;
          throw new ApiError("Too Many Requests", 429, 4_000);
        }
      },
      clock: clock.now,
      setTimer: (fn, ms) => {
        const entry = { fn, ms, cleared: false };
        timers.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (handle) => {
        (handle as unknown as { cleared: boolean }).cleared = true;
      },
    });

    await controller.ack("env-1");
    expect(calls).toEqual(["env-1"]);
    expect(controller.pendingCount()).toBe(1);
    expect(controller.getBackoffUntil()).toBe(clock.now() + 4_000);
    expect(timers[0]?.ms).toBe(4_000);

    // Subsequent acks during backoff are queued without hitting the server.
    clock.advance(1_000);
    await controller.ack("env-2");
    expect(calls).toEqual(["env-1"]);
    expect(controller.pendingCount()).toBe(2);

    // Once backoff expires, flushDue drains both queued envelopes cleanly.
    clock.advance(3_000);
    await controller.flushDue();
    expect(calls).toEqual(["env-1", "env-1", "env-2"]);
    expect(controller.pendingCount()).toBe(0);

    controller.stop();
  });

  it("uses exponential backoff when Retry-After is absent and clears timer on stop", async () => {
    const clock = fakeClock();
    const delays: number[] = [];
    const cleared: number[] = [];
    let attempt = 0;

    const controller = new AckBackoffController({
      ack: async () => {
        attempt += 1;
        throw new ApiError("Too Many Requests", 429);
      },
      clock: clock.now,
      setTimer: (_fn, ms) => {
        delays.push(ms);
        return delays.length as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (handle) => {
        cleared.push(handle as unknown as number);
      },
    });

    await controller.ack("e1");
    expect(controller.getBackoffUntil()).toBe(clock.now() + 1_000);
    clock.advance(1_000);
    await controller.flushDue();
    expect(attempt).toBe(2);
    expect(controller.getBackoffUntil()).toBe(clock.now() + 2_000);

    controller.stop();
    expect(cleared.length).toBeGreaterThan(0);
  });

  it("SyncFetchAndAck honors Retry-After on getPending 429 and flushes due acks on next pull", async () => {
    appLockStore.unlock();
    try {
    const clock = fakeClock();
    const flushDueAcks = vi.fn().mockResolvedValue(undefined);
    const getPending = vi
      .fn()
      .mockRejectedValueOnce(new ApiError("Too Many Requests", 429, 12_000))
      .mockResolvedValueOnce([]);

    const fetchAndAck = new SyncFetchAndAck({
      messagesApi: { getPending } as never,
      authStore: { getDeviceId: async () => "dev-1" } as never,
      identityStore: {} as never,
      inbound: { expireStaleMessageRequests: async () => undefined, processEnvelope: async () => undefined } as never,
      groupStore: null,
      clock: clock.now,
      getGroupSenderKeyService: () => null,
      getGroupSyncService: () => null,
      isOutboundInFlight: () => false,
      markPullDeferred: () => undefined,
      consumePullDeferred: () => false,
      isStopped: () => false,
      pullPending: async () => undefined,
      flushDueAcks,
    });

    await fetchAndAck.pullPendingInner();
    expect(getPending).toHaveBeenCalledTimes(1);

    // Still within 12s Retry-After window -> skipped.
    clock.advance(6_000);
    await fetchAndAck.pullPendingInner();
    expect(getPending).toHaveBeenCalledTimes(1);

    // After Retry-After expires -> flushes due acks and pulls again.
    clock.advance(6_000);
    await fetchAndAck.pullPendingInner();
    expect(flushDueAcks).toHaveBeenCalledTimes(2);
    expect(getPending).toHaveBeenCalledTimes(2);
    } finally {
      appLockStore.lock();
    }
  });
});
