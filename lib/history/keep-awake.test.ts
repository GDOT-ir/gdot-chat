/**
 * Keep-awake policy for the chat-history progress screen (round 1b follow-up): on only while a
 * transfer runs and the screen is focused; calls applied in order; failures never throw.
 */
import { describe, expect, it } from "vitest";

import { HistoryKeepAwake, isTransferRunning, shouldKeepAwake } from "./keep-awake";
import type { HistoryPhase } from "./history-transfer-service";

function fakeApi(opts: { fail?: boolean; delayMs?: number } = {}) {
  const calls: string[] = [];
  const wait = () => new Promise((r) => setTimeout(r, opts.delayMs ?? 0));
  return {
    calls,
    activateKeepAwakeAsync: async (tag: string) => {
      await wait();
      if (opts.fail) throw new Error("unsupported");
      calls.push("on:" + tag);
    },
    deactivateKeepAwake: async (tag: string) => {
      await wait();
      if (opts.fail) throw new Error("unsupported");
      calls.push("off:" + tag);
    },
  };
}

const ALL: HistoryPhase[] = ["idle", "showing_qr", "waiting", "sending", "receiving", "finishing", "paused", "done", "failed", "cancelled"];

describe("history keep-awake policy", () => {
  it("runs only in waiting / sending / receiving / finishing", () => {
    expect(ALL.filter(isTransferRunning)).toEqual(["waiting", "sending", "receiving", "finishing"]);
  });

  it("keeps awake only while running AND focused", () => {
    for (const p of ALL) {
      expect(shouldKeepAwake(p, false)).toBe(false);
      expect(shouldKeepAwake(p, true)).toBe(isTransferRunning(p));
    }
    for (const p of ["paused", "done", "failed", "cancelled", "showing_qr", "idle"] as HistoryPhase[]) expect(shouldKeepAwake(p, true)).toBe(false);
  });

  it("activates and deactivates with its own tag, without repeating calls", async () => {
    const api = fakeApi();
    const k = new HistoryKeepAwake(api, "t-" + Math.random());
    await k.set(false);
    await k.set(true);
    await k.set(true);
    expect(k.active).toBe(true);
    await k.set(false);
    expect(k.active).toBe(false);
    expect(api.calls.map((c) => c.split(":")[0])).toEqual(["on", "off"]);
  });

  it("a quick on → off ends released even when activation is slow", async () => {
    const api = fakeApi({ delayMs: 20 });
    const k = new HistoryKeepAwake(api);
    const a = k.set(true);
    const b = k.set(false);
    await Promise.all([a, b]);
    expect(k.active).toBe(false);
    // Whatever was switched on was switched off again afterwards.
    expect(api.calls.filter((c) => c.startsWith("on")).length).toBe(api.calls.filter((c) => c.startsWith("off")).length);
    expect(api.calls.at(-1) ?? "off").toMatch(/^off/);
  });

  it("off while an activation is still running is applied right after it", async () => {
    const api = fakeApi({ delayMs: 20 });
    const k = new HistoryKeepAwake(api);
    const a = k.set(true);
    await new Promise((r) => setTimeout(r, 5));
    const b = k.set(false);
    await Promise.all([a, b]);
    expect(api.calls).toEqual(["on:gdot-history-transfer", "off:gdot-history-transfer"]);
    expect(k.active).toBe(false);
  });

  it("a platform without keep-awake does not break anything", async () => {
    const k = new HistoryKeepAwake(fakeApi({ fail: true }));
    await expect(k.set(true)).resolves.toBeUndefined();
    await expect(k.set(false)).resolves.toBeUndefined();
    expect(k.active).toBe(false);
  });
});
