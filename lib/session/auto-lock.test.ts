/**
 * Phase 2 round 5 — API tests of the auto-lock decisions against a fake monotonic clock, fake
 * timers and fake AppState events: the timeout matrix (just before / after), reboot and clock
 * going backwards, suppressed background (OS sheet), "inactive", a background during a PIN unlock,
 * and the foreground idle lock (touch resets, keyboard counts, background time counts).
 * Each test builds its own controller.
 */
import { describe, expect, it } from "vitest";

import type { LockoutTime } from "@/lib/crypto/pin-lockout";
import { AutoLockController } from "./auto-lock";

function rig(opts: { timeoutMs?: number; idleMs?: number; unlocked?: boolean } = {}) {
  const clock: { t: LockoutTime } = { t: { mono: 1_000_000 + Math.floor(Math.random() * 1e6), bootId: `boot-${crypto.randomUUID()}` } };
  const state = { unlocked: opts.unlocked ?? true, suppressed: false, locks: 0 };
  const timers: { id: number; at: number; fn: () => void }[] = [];
  let nextId = 1;
  const advance = (ms: number) => {
    const target = clock.t.mono + ms;
    for (;;) {
      const due = timers.filter((t) => t.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      timers.splice(timers.indexOf(due), 1);
      clock.t = { ...clock.t, mono: due.at };
      due.fn();
    }
    clock.t = { ...clock.t, mono: target };
  };
  const c = new AutoLockController({
    clock: () => clock.t,
    lock: () => {
      state.locks++;
      state.unlocked = false;
      c.onLocked();
    },
    isUnlocked: () => state.unlocked,
    isSuppressed: () => state.suppressed,
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.push({ id, at: clock.t.mono + ms, fn });
      return id;
    },
    clearTimer: (h) => {
      const i = timers.findIndex((t) => t.id === h);
      if (i >= 0) timers.splice(i, 1);
    },
  });
  c.setPrefs({ timeoutMs: opts.timeoutMs ?? 0, idleMs: opts.idleMs ?? 0 });
  if (state.unlocked) c.onUnlocked();
  return { c, clock, state, advance, timers };
}

describe("background timeout", () => {
  it("Immediately: locks as soon as the app is in the background", () => {
    const r = rig({ timeoutMs: 0 });
    r.c.onAppState("background");
    expect(r.state.locks).toBe(1);
  });

  for (const [label, timeoutMs] of [["30 s", 30_000], ["1 min", 60_000], ["5 min", 300_000], ["15 min", 900_000]] as const) {
    it(`${label}: still open just before, locked at and after the timeout`, () => {
      const before = rig({ timeoutMs });
      before.c.onAppState("background");
      expect(before.state.locks).toBe(0);
      before.advance(timeoutMs - 1);
      before.c.onAppState("active");
      expect(before.state.locks).toBe(0);

      const at = rig({ timeoutMs });
      at.c.onAppState("background");
      at.advance(timeoutMs);
      at.c.onAppState("active");
      expect(at.state.locks).toBe(1);

      const after = rig({ timeoutMs });
      after.c.onAppState("background");
      after.advance(timeoutMs * 3);
      after.c.onAppState("active");
      expect(after.state.locks).toBe(1);
    });
  }

  it("a reboot (other boot id) or a clock that went backwards locks on return", () => {
    const a = rig({ timeoutMs: 300_000 });
    a.c.onAppState("background");
    a.clock.t = { mono: 5, bootId: `boot-${crypto.randomUUID()}` };
    a.c.onAppState("active");
    expect(a.state.locks).toBe(1);

    const b = rig({ timeoutMs: 300_000 });
    b.c.onAppState("background");
    b.clock.t = { ...b.clock.t, mono: b.clock.t.mono - 10 };
    b.c.onAppState("active");
    expect(b.state.locks).toBe(1);
  });

  it("the wall clock is irrelevant: only the injected monotonic clock decides", () => {
    const r = rig({ timeoutMs: 60_000 });
    const realNow = Date.now;
    try {
      r.c.onAppState("background");
      Date.now = () => realNow() + 86_400_000;
      r.advance(1_000);
      r.c.onAppState("active");
      expect(r.state.locks).toBe(0);
    } finally {
      Date.now = realNow;
    }
  });

  it("inactive never locks or starts the timer; an already locked app is left alone", () => {
    const r = rig({ timeoutMs: 0 });
    r.c.onAppState("inactive");
    r.c.onAppState("unknown");
    expect(r.state.locks).toBe(0);
    const locked = rig({ timeoutMs: 0, unlocked: false });
    locked.c.onAppState("background");
    locked.c.onAppState("active");
    expect(locked.state.locks).toBe(0);
  });

  it("a background while an OS sheet is open (suppressed) is ignored, also on return", () => {
    for (const timeoutMs of [0, 30_000]) {
      const r = rig({ timeoutMs });
      r.state.suppressed = true;
      r.c.onAppState("background");
      r.advance(10 * 60_000);
      r.c.onAppState("active");
      expect(r.state.locks).toBe(0);
    }
  });
});

describe("background during a PIN unlock (SEC-15)", () => {
  it("Immediately: the unlock that finishes after leaving the app is locked again at once", () => {
    const r = rig({ timeoutMs: 0, unlocked: false });
    r.c.beginUnlock();
    r.c.onAppState("background");
    r.state.unlocked = true; // the unlock completes while backgrounded
    r.c.onUnlocked();
    expect(r.state.locks).toBe(1);
  });

  it("Immediately: also when the app was already back in the foreground by the time it finished", () => {
    const r = rig({ timeoutMs: 0, unlocked: false });
    r.c.beginUnlock();
    r.c.onAppState("background");
    r.c.onAppState("active");
    r.state.unlocked = true;
    r.c.onUnlocked();
    expect(r.state.locks).toBe(1);
  });

  it("5 min: judged by the time away — fine after 1 min, locked after 6", () => {
    const fine = rig({ timeoutMs: 300_000, unlocked: false });
    fine.c.beginUnlock();
    fine.c.onAppState("background");
    fine.advance(60_000);
    fine.c.onAppState("active");
    fine.state.unlocked = true;
    fine.c.onUnlocked();
    expect(fine.state.locks).toBe(0);

    const late = rig({ timeoutMs: 300_000, unlocked: false });
    late.c.beginUnlock();
    late.c.onAppState("background");
    late.advance(360_000);
    late.c.onAppState("active");
    late.state.unlocked = true;
    late.c.onUnlocked();
    expect(late.state.locks).toBe(1);
  });

  it("a normal unlock with no background in between does not lock; a failed unlock forgets the background", () => {
    const ok = rig({ timeoutMs: 0, unlocked: false });
    ok.c.beginUnlock();
    ok.state.unlocked = true;
    ok.c.onUnlocked();
    expect(ok.state.locks).toBe(0);

    const failed = rig({ timeoutMs: 0, unlocked: false });
    failed.c.beginUnlock();
    failed.c.onAppState("background");
    failed.c.endUnlock();
    failed.state.unlocked = true;
    failed.c.onUnlocked();
    expect(failed.state.locks).toBe(0);
  });

  it("a background on the lock screen with no unlock running is not remembered", () => {
    const r = rig({ timeoutMs: 0, unlocked: false });
    r.c.onAppState("background");
    r.c.onAppState("active");
    r.state.unlocked = true;
    r.c.onUnlocked();
    expect(r.state.locks).toBe(0);
  });
});

describe("foreground idle lock", () => {
  it("off by default: never locks while the app stays open", () => {
    const r = rig();
    r.advance(24 * 3_600_000);
    expect(r.state.locks).toBe(0);
  });

  for (const idleMs of [120_000, 300_000, 900_000]) {
    it(`${idleMs / 60_000} min without touch locks; just before it does not`, () => {
      const r = rig({ idleMs });
      r.advance(idleMs - 1);
      expect(r.state.locks).toBe(0);
      r.advance(1);
      expect(r.state.locks).toBe(1);
    });
  }

  it("a touch resets the idle time (and the keyboard showing counts as one)", () => {
    const r = rig({ idleMs: 120_000 });
    r.advance(100_000);
    r.c.onTouch();
    r.advance(100_000);
    expect(r.state.locks).toBe(0);
    r.c.onTouch(); // what the keyboard-shown listener calls
    r.advance(119_999);
    expect(r.state.locks).toBe(0);
    r.advance(1);
    expect(r.state.locks).toBe(1);
  });

  it("time in the background counts as idle: back after the idle time → locked even if the timeout allows", () => {
    const r = rig({ timeoutMs: 900_000, idleMs: 120_000 });
    r.c.onAppState("background");
    r.advance(130_000);
    r.c.onAppState("active");
    expect(r.state.locks).toBe(1);
    const ok = rig({ timeoutMs: 900_000, idleMs: 300_000 });
    ok.c.onAppState("background");
    ok.advance(130_000);
    ok.c.onAppState("active");
    expect(ok.state.locks).toBe(0);
    ok.advance(299_999);
    expect(ok.state.locks).toBe(0);
    ok.advance(1);
    expect(ok.state.locks).toBe(1);
  });

  it("does not lock while an OS sheet is open; checks again a full period later", () => {
    const r = rig({ idleMs: 120_000 });
    r.state.suppressed = true;
    r.advance(130_000); // the timer at 120 s found the sheet open and re-armed for 120 s more
    expect(r.state.locks).toBe(0);
    r.state.suppressed = false;
    r.advance(109_999);
    expect(r.state.locks).toBe(0);
    r.advance(1);
    expect(r.state.locks).toBe(1);
  });

  it("a lock (any cause) cancels the timer; changing the setting re-arms it; touches while locked are ignored", () => {
    const r = rig({ idleMs: 120_000 });
    r.state.unlocked = false;
    r.c.onLocked();
    expect(r.timers).toHaveLength(0);
    r.c.onTouch();
    r.advance(300_000);
    expect(r.state.locks).toBe(0);
    r.state.unlocked = true;
    r.c.onUnlocked();
    expect(r.timers).toHaveLength(1);
    r.c.setPrefs({ timeoutMs: 0, idleMs: 0 });
    expect(r.timers).toHaveLength(0);
    r.c.setPrefs({ timeoutMs: 0, idleMs: 300_000 });
    r.advance(299_999);
    expect(r.state.locks).toBe(0);
    r.advance(1);
    expect(r.state.locks).toBe(1);
  });
});
