import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api/api-client";
import type { MessageEnvelopeDto } from "@/lib/api/api-types";
import { appLockStore } from "@/lib/session/app-lock-store";

import { SyncFetchAndAck } from "./fetch-and-ack";

function fakeClock(start = 10_000) {
  let now = start;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function makeEnvelope(id: string, kind: "dm" | "group"): MessageEnvelopeDto {
  return {
    id,
    senderUserId: "user-peer",
    senderDeviceId: "dev-peer",
    recipientDeviceId: "dev-1",
    ciphertext: kind === "group" ? "group-ct" : "dm-ct",
    type: kind === "group" ? 4 : 3,
    createdAt: new Date(10_000).toISOString(),
  } as unknown as MessageEnvelopeDto;
}

describe("SyncFetchAndAck transient failure retry scheduling", () => {
  afterEach(() => {
    appLockStore.lock();
  });

  it("schedules a retry after a transient network failure and delivers pending 1:1 and group envelopes", async () => {
    appLockStore.unlock();
    const clock = fakeClock();
    const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
    const processed: string[] = [];
    const dmEnv = makeEnvelope("env-dm-1", "dm");
    const groupEnv = makeEnvelope("env-group-1", "group");

    const getPending = vi
      .fn()
      .mockRejectedValueOnce(new Error("Cannot reach API (Network request failed)"))
      .mockResolvedValueOnce([dmEnv, groupEnv]);

    let fetchAndAck!: SyncFetchAndAck;
    const pullPending = vi.fn(async () => {
      await fetchAndAck.pullPendingInner();
    });

    fetchAndAck = new SyncFetchAndAck({
      messagesApi: { getPending } as never,
      authStore: { getDeviceId: async () => "dev-1" } as never,
      identityStore: {} as never,
      inbound: {
        expireStaleMessageRequests: async () => undefined,
        processEnvelope: async (env: MessageEnvelopeDto) => {
          processed.push(env.id);
        },
      } as never,
      groupStore: null,
      clock: clock.now,
      getGroupSenderKeyService: () => null,
      getGroupSyncService: () => null,
      isOutboundInFlight: () => false,
      markPullDeferred: () => undefined,
      consumePullDeferred: () => false,
      isStopped: () => false,
      pullPending,
      setTimer: (fn: () => void, ms: number) => {
        const entry = { fn, ms, cleared: false };
        timers.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (handle: ReturnType<typeof setTimeout>) => {
        (handle as unknown as { cleared: boolean }).cleared = true;
      },
    });

    await fetchAndAck.pullPendingInner();
    expect(getPending).toHaveBeenCalledTimes(1);
    expect(processed).toEqual([]);
    expect(timers).toHaveLength(1);
    expect(timers[0]?.ms).toBe(5_000);

    // Advance clock to backoff expiry and fire the scheduled retry timer.
    clock.advance(5_000);
    timers[0]!.fn();
    await vi.waitFor(() => expect(getPending).toHaveBeenCalledTimes(2));
    expect(processed).toEqual(["env-dm-1", "env-group-1"]);
  });

  it("backs off exponentially up to 30s on consecutive failures and resets after success", async () => {
    appLockStore.unlock();
    const clock = fakeClock();
    const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];

    const getPending = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline 1"))
      .mockRejectedValueOnce(new Error("offline 2"))
      .mockRejectedValueOnce(new Error("offline 3"))
      .mockRejectedValueOnce(new Error("offline 4"))
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error("offline again"));

    let fetchAndAck!: SyncFetchAndAck;
    const pullPending = vi.fn(async () => {
      await fetchAndAck.pullPendingInner();
    });

    fetchAndAck = new SyncFetchAndAck({
      messagesApi: { getPending } as never,
      authStore: { getDeviceId: async () => "dev-1" } as never,
      identityStore: {} as never,
      inbound: {
        expireStaleMessageRequests: async () => undefined,
        processEnvelope: async () => undefined,
      } as never,
      groupStore: null,
      clock: clock.now,
      getGroupSenderKeyService: () => null,
      getGroupSyncService: () => null,
      isOutboundInFlight: () => false,
      markPullDeferred: () => undefined,
      consumePullDeferred: () => false,
      isStopped: () => false,
      pullPending,
      setTimer: (fn: () => void, ms: number) => {
        const entry = { fn, ms, cleared: false };
        timers.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (handle: ReturnType<typeof setTimeout>) => {
        (handle as unknown as { cleared: boolean }).cleared = true;
      },
    });

    // 4 consecutive failures: 5s, 10s, 20s, 30s (capped).
    for (const expectedDelay of [5_000, 10_000, 20_000, 30_000]) {
      await fetchAndAck.pullPendingInner();
      expect(timers.at(-1)?.ms).toBe(expectedDelay);
      clock.advance(expectedDelay);
    }

    // Success resets consecutive failure count.
    await fetchAndAck.pullPendingInner();
    expect(getPending).toHaveBeenCalledTimes(5);

    // Next failure starts back at 5s.
    await fetchAndAck.pullPendingInner();
    expect(timers.at(-1)?.ms).toBe(5_000);
  });

  it("schedules retry for HTTP 429 Retry-After and cancels timer on stop", async () => {
    appLockStore.unlock();
    const clock = fakeClock();
    const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
    let stopped = false;

    const getPending = vi
      .fn()
      .mockRejectedValueOnce(new ApiError("Too Many Requests", 429, 12_000));

    const pullPending = vi.fn(async () => undefined);
    const fetchAndAck = new SyncFetchAndAck({
      messagesApi: { getPending } as never,
      authStore: { getDeviceId: async () => "dev-1" } as never,
      identityStore: {} as never,
      inbound: {
        expireStaleMessageRequests: async () => undefined,
        processEnvelope: async () => undefined,
      } as never,
      groupStore: null,
      clock: clock.now,
      getGroupSenderKeyService: () => null,
      getGroupSyncService: () => null,
      isOutboundInFlight: () => false,
      markPullDeferred: () => undefined,
      consumePullDeferred: () => false,
      isStopped: () => stopped,
      pullPending,
      setTimer: (fn: () => void, ms: number) => {
        const entry = { fn, ms, cleared: false };
        timers.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (handle: ReturnType<typeof setTimeout>) => {
        (handle as unknown as { cleared: boolean }).cleared = true;
      },
    });

    await fetchAndAck.pullPendingInner();
    expect(timers).toHaveLength(1);
    expect(timers[0]?.ms).toBe(12_000);

    stopped = true;
    fetchAndAck.stop();
    expect(timers[0]?.cleared).toBe(true);
    timers[0]!.fn();
    expect(pullPending).not.toHaveBeenCalled();
  });
});
