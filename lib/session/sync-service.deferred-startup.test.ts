/**
 * Post-unlock startup: SignalR / the first inbox pull never wait for pre-key replenishment or
 * media resume; that non-urgent work is deferred until the UI settles and is cancelled cleanly by
 * stop() / lock. Every test builds its own service and fakes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DbLockedError } from "@/lib/db/db-errors";
import { MemoryEnvelopeAttemptStore } from "@/lib/db/envelope-attempt-store";
import { MemoryEnvelopeQuarantineStore } from "@/lib/db/envelope-quarantine-store";
import { MemoryOutboxStore } from "@/lib/db/outbox-store";
import { appLockStore } from "@/lib/session/app-lock-store";
import { SyncService } from "@/lib/session/sync-service";
import {
  MemoryConversationStore,
  MemoryIdentityStore,
  MemoryMessageStore,
  MemoryReactionStore,
  MemorySessionStore,
} from "@/lib/test/memory-stores";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type Fakes = {
  events: string[];
  replenish: ReturnType<typeof vi.fn>;
  resume: ReturnType<typeof vi.fn>;
};

function build(opts: {
  replenish?: () => Promise<void>;
  resume?: () => Promise<void>;
} = {}): { sync: SyncService } & Fakes {
  const events: string[] = [];
  const replenish = vi.fn(async () => {
    events.push("replenish:start");
    await opts.replenish?.();
    events.push("replenish:end");
  });
  const resume = vi.fn(async () => {
    events.push("resume");
    await opts.resume?.();
  });
  const sync = new SyncService(
    {
      abortBackground: async () => undefined,
      send: async () => ({ envelopeId: crypto.randomUUID() }),
      getPending: async () => {
        events.push("pull");
        return [];
      },
      ack: async () => undefined,
    } as never,
    {
      runWithTransportPaused: async <T>(fn: () => Promise<T>) => fn(),
      setPreKeysLowHandler: () => undefined,
      setSessionResetHandler: () => undefined,
      setGroupMembershipChangedHandler: () => undefined,
      setEnvelopeHandler: () => undefined,
      setConnectionHandler: () => undefined,
      disconnect: async () => undefined,
      isConnected: () => false,
      connect: async () => {
        events.push("connect");
      },
    } as never,
    { replenishLocalPreKeysIfNeeded: replenish } as never,
    new MemoryMessageStore(),
    new MemoryConversationStore(),
    new MemoryIdentityStore(),
    {
      getAccessToken: async () => `token-${crypto.randomUUID()}`,
      getDeviceId: async () => crypto.randomUUID(),
      getUserId: () => crypto.randomUUID(),
      clearSessionExpired: async () => undefined,
    } as never,
    new MemoryReactionStore(),
    { resumeInterrupted: resume } as never,
    {
      quarantineStore: new MemoryEnvelopeQuarantineStore(),
      attemptStore: new MemoryEnvelopeAttemptStore(),
      sessionResetApi: { request: async () => undefined } as never,
      sessionStore: new MemorySessionStore(),
      outboxStore: new MemoryOutboxStore(),
    },
  );
  return { sync, events, replenish, resume };
}

describe("SyncService deferred startup work", () => {
  beforeEach(() => appLockStore.unlock());
  afterEach(() => appLockStore.lock());

  it("start() resolves without running pre-key replenish / media resume; they run afterwards, replenish first", async () => {
    const { sync, events, replenish, resume } = build();
    await sync.start();
    expect(replenish).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();

    await sync.whenStartupIdle();
    expect(replenish).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledTimes(1);
    expect(events.indexOf("replenish:end")).toBeLessThan(events.indexOf("resume"));
    await sync.stop();
  });

  it("the first inbox pull is not queued behind the pre-key top-up", async () => {
    const { sync, events } = build({ replenish: () => delay(30) });
    await sync.start();
    await delay(60);
    await sync.whenStartupIdle();
    expect(events).toContain("pull");
    expect(events.indexOf("pull")).toBeLessThan(events.indexOf("replenish:start"));
    await sync.stop();
  });

  it("stop() before the deferred work starts cancels it for good", async () => {
    const { sync, replenish, resume } = build();
    await sync.start();
    await sync.stop();
    await delay(20);
    expect(replenish).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
    // Nothing left waiting.
    await expect(sync.whenStartupIdle()).resolves.toBeUndefined();
  });

  it("locking before the deferred work starts skips it", async () => {
    const { sync, replenish, resume } = build();
    await sync.start();
    appLockStore.lock();
    await sync.whenStartupIdle();
    expect(replenish).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
    await sync.stop();
  });

  it("locking while the replenish runs skips the media resume", async () => {
    const { sync, replenish, resume } = build({
      replenish: async () => {
        appLockStore.lock();
        throw new DbLockedError();
      },
    });
    await sync.start();
    await sync.whenStartupIdle();
    expect(replenish).toHaveBeenCalledTimes(1);
    expect(resume).not.toHaveBeenCalled();
    await sync.stop();
  });

  it("stop() waits for a replenish already running", async () => {
    let finished = false;
    const { sync } = build({
      replenish: async () => {
        await delay(40);
        finished = true;
      },
    });
    await sync.start();
    await delay(15);
    expect(finished).toBe(false);
    await sync.stop();
    expect(finished).toBe(true);
  });

  it("a failing replenish neither rejects start() nor blocks the media resume", async () => {
    vi.stubGlobal("__DEV__", true);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { sync, resume } = build({
      replenish: async () => {
        throw new Error("network down");
      },
    });
    await expect(sync.start()).resolves.toBeUndefined();
    await sync.whenStartupIdle();
    expect(resume).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
    vi.unstubAllGlobals();
    await sync.stop();
  });

  it("a restart after stop() schedules the work again", async () => {
    const { sync, replenish } = build();
    await sync.start();
    await sync.stop();
    await sync.start();
    await sync.whenStartupIdle();
    expect(replenish).toHaveBeenCalledTimes(1);
    await sync.stop();
  });
});
