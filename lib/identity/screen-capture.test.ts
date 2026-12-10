/** Phase 2 round 5 — the shared FLAG_SECURE owner: any wanting party keeps it on; no needless native calls. */
import { describe, expect, it } from "vitest";

import { ScreenCapture } from "./screen-capture";

function rig() {
  const calls: boolean[] = [];
  const sc = new ScreenCapture(async (b) => void calls.push(b));
  return { sc, calls };
}

describe("ScreenCapture", () => {
  it("is on when any of recovery screen, setting or switcher cover wants it", async () => {
    const { sc, calls } = rig();
    await sc.set({ setting: true });
    await sc.set({ forced: true });
    await sc.set({ setting: false });
    expect(sc.blocked).toBe(true); // the recovery screen still needs it
    await sc.set({ switcherCover: true });
    await sc.set({ forced: false });
    expect(sc.blocked).toBe(true);
    await sc.set({ switcherCover: false });
    expect(sc.blocked).toBe(false);
    expect(calls).toEqual([true, false]); // only changes reach the native call
  });

  it("closing a recovery screen does not clear the screenshot setting", async () => {
    const { sc, calls } = rig();
    await sc.set({ setting: true });
    await sc.set({ forced: true });
    await sc.set({ forced: false });
    expect(sc.blocked).toBe(true);
    expect(calls).toEqual([true]);
  });

  it("a failing native call is retried on the next change", async () => {
    let fail = true;
    const calls: boolean[] = [];
    const sc = new ScreenCapture(async (b) => {
      calls.push(b);
      if (fail) throw new Error("no activity");
    });
    await sc.set({ setting: true });
    fail = false;
    await sc.set({ setting: true });
    expect(calls).toEqual([true, true]);
  });
});
