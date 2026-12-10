/**
 * API tests of the external-activity exemption (the app's OWN system prompts: permission dialog,
 * later pickers): fake monotonic clock, fake timers, fake AppState events. Each test builds its own
 * controller, so nothing depends on shared state. Safeguards under test:
 *  a) only while unlocked   b) in-app helper only   c) single use, ends after active + margin
 *  d) hard cap              e) a second background locks    f) leaving from the prompt
 *  g) independent of the isSuppressed counter (biometric prompt, auth screens)
 */
import { describe, expect, it } from "vitest";

import type { LockoutTime } from "@/lib/crypto/pin-lockout";
import {
  AutoLockController,
  EXTERNAL_ACTIVITY_CEILING_MS,
  EXTERNAL_ACTIVITY_MARGIN_MS,
  EXTERNAL_ACTIVITY_MAX_MS,
} from "./auto-lock";
import {
  clearExternalActivityHost,
  setExternalActivityHost,
  withExternalActivityLockExemption,
} from "./external-activity-lock-exemption";

function rig(opts: { timeoutMs?: number; idleMs?: number; unlocked?: boolean } = {}) {
  const clock: { t: LockoutTime } = {
    t: { mono: 1_000_000 + Math.floor(Math.random() * 1e6), bootId: `boot-${crypto.randomUUID()}` },
  };
  const state = { unlocked: opts.unlocked ?? true, suppressed: false, locks: 0 };
  const timers: { id: number; at: number; fn: () => void }[] = [];
  let nextId = 1;
  /** Moves time forward, firing timers on the way (the app is in the foreground). */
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
  /** Time passes while JS timers are frozen (a backgrounded app): nothing fires. */
  const advanceFrozen = (ms: number) => {
    clock.t = { ...clock.t, mono: clock.t.mono + ms };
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
  return { c, clock, state, advance, advanceFrozen, timers };
}

const CAP = EXTERNAL_ACTIVITY_MAX_MS;

describe("(c) one round trip: background -> active", () => {
  it("without an exemption the same round trip locks (Immediately) - the bug", () => {
    const r = rig();
    r.c.onAppState("background");
    expect(r.state.locks).toBe(1);
  });

  it("an exempted round trip does not lock, before or after the app returns", () => {
    const r = rig();
    const settle = r.c.beginExternalActivity()!;
    expect(settle).toBeTypeOf("function");
    r.c.onAppState("inactive");
    r.c.onAppState("background");
    expect(r.state.locks).toBe(0);
    r.advanceFrozen(4_000);
    r.c.onAppState("active");
    settle();
    expect(r.state.locks).toBe(0);
    expect(r.state.unlocked).toBe(true);
  });

  it("result arrives BEFORE the resume: stays exempt until the app is active, then ends after the margin", () => {
    const r = rig();
    const settle = r.c.beginExternalActivity()!;
    r.c.onAppState("background");
    settle(); // permission result delivered while still away
    r.advanceFrozen(2_000);
    expect(r.c.hasExternalActivity).toBe(true);
    r.c.onAppState("active");
    expect(r.state.locks).toBe(0);
    expect(r.c.hasExternalActivity).toBe(true);
    r.advance(EXTERNAL_ACTIVITY_MARGIN_MS - 1);
    expect(r.c.hasExternalActivity).toBe(true);
    r.advance(1);
    expect(r.c.hasExternalActivity).toBe(false);
  });

  it("result arrives AFTER the resume: ends only after it settled, plus the margin", () => {
    const r = rig();
    const settle = r.c.beginExternalActivity()!;
    r.c.onAppState("background");
    r.c.onAppState("active");
    r.advance(EXTERNAL_ACTIVITY_MARGIN_MS * 3); // active, but the promise has not settled yet
    expect(r.c.hasExternalActivity).toBe(true);
    settle();
    expect(r.c.hasExternalActivity).toBe(true);
    r.advance(EXTERNAL_ACTIVITY_MARGIN_MS);
    expect(r.c.hasExternalActivity).toBe(false);
    expect(r.state.locks).toBe(0);
  });

  it("result before the background event even reaches JS: the margin still covers that background", () => {
    const r = rig();
    const settle = r.c.beginExternalActivity()!;
    settle();
    r.advance(EXTERNAL_ACTIVITY_MARGIN_MS - 1);
    r.c.onAppState("background");
    expect(r.state.locks).toBe(0);
    r.c.onAppState("active");
    expect(r.state.locks).toBe(0);
  });

  it("a prompt that never sends the app away (already granted, iOS): ends after settle + margin, then a background locks", () => {
    const r = rig();
    const settle = r.c.beginExternalActivity()!;
    settle();
    r.advance(EXTERNAL_ACTIVITY_MARGIN_MS);
    expect(r.c.hasExternalActivity).toBe(false);
    r.c.onAppState("background");
    expect(r.state.locks).toBe(1);
  });

  it("a cancelled / failed prompt (settle called) is not exempt for longer than the margin", () => {
    const r = rig();
    const settle = r.c.beginExternalActivity()!;
    settle();
    settle(); // idempotent
    r.advance(EXTERNAL_ACTIVITY_MARGIN_MS + 1);
    r.c.onAppState("background");
    expect(r.state.locks).toBe(1);
  });
});

describe("(e) a second background locks as usual", () => {
  it("after the exempted round trip, the next background locks (even inside the margin)", () => {
    const r = rig();
    const settle = r.c.beginExternalActivity()!;
    r.c.onAppState("background");
    r.c.onAppState("active");
    settle();
    expect(r.state.locks).toBe(0);
    r.advance(10); // still inside the margin
    r.c.onAppState("background");
    expect(r.state.locks).toBe(1);
  });

  it("two backgrounds before the prompt returns: the second locks", () => {
    const r = rig();
    r.c.beginExternalActivity();
    r.c.onAppState("background");
    r.c.onAppState("background");
    expect(r.state.locks).toBe(1);
  });

  it("one exemption never covers a later, separate prompt", () => {
    const r = rig();
    const s1 = r.c.beginExternalActivity()!;
    r.c.onAppState("background");
    r.c.onAppState("active");
    s1();
    r.advance(EXTERNAL_ACTIVITY_MARGIN_MS);
    const s2 = r.c.beginExternalActivity()!;
    r.c.onAppState("background");
    r.c.onAppState("active");
    s2();
    expect(r.state.locks).toBe(0);
    r.advance(EXTERNAL_ACTIVITY_MARGIN_MS);
    r.c.onAppState("background");
    expect(r.state.locks).toBe(1);
  });
});

describe("(a) only while unlocked", () => {
  it("while locked: no exemption is granted", () => {
    const r = rig({ unlocked: false });
    expect(r.c.beginExternalActivity()).toBeNull();
    expect(r.c.hasExternalActivity).toBe(false);
  });

  it("an exemption asked for while locked does not survive an unlock", () => {
    const r = rig({ unlocked: false });
    r.c.beginExternalActivity();
    r.state.unlocked = true;
    r.c.onUnlocked();
    r.c.onAppState("background");
    expect(r.state.locks).toBe(1);
  });

  it("locking (any cause) ends the exemption at once", () => {
    const r = rig();
    r.c.beginExternalActivity();
    expect(r.c.hasExternalActivity).toBe(true);
    r.state.unlocked = false;
    r.c.onLocked();
    expect(r.c.hasExternalActivity).toBe(false);
    expect(r.timers.length).toBe(0);
  });
});

describe("(d)/(f) hard cap and leaving from the prompt", () => {
  it("back exactly at the cap is fine, one ms later locks on return", () => {
    const ok = rig();
    ok.c.beginExternalActivity();
    ok.c.onAppState("background");
    ok.advanceFrozen(CAP);
    ok.c.onAppState("active");
    expect(ok.state.locks).toBe(0);

    const late = rig();
    late.c.beginExternalActivity();
    late.c.onAppState("background");
    late.advanceFrozen(CAP + 1);
    late.c.onAppState("active");
    expect(late.state.locks).toBe(1);
  });

  it("home pressed from the dialog and back within the cap: allowed (accepted residual risk)", () => {
    const r = rig();
    r.c.beginExternalActivity();
    r.c.onAppState("background");
    r.advanceFrozen(CAP - 5_000);
    r.c.onAppState("active");
    expect(r.state.locks).toBe(0);
  });

  it("home pressed from the dialog and timers still running: locks when the cap runs out, no return needed", () => {
    const r = rig();
    r.c.beginExternalActivity();
    r.c.onAppState("background");
    r.advance(CAP - 1);
    expect(r.state.locks).toBe(0);
    r.advance(1);
    expect(r.state.locks).toBe(1);
    expect(r.c.hasExternalActivity).toBe(false);
  });

  it("an exemption in the foreground that outlives the cap simply ends (no lock), later backgrounds lock", () => {
    const r = rig();
    r.c.beginExternalActivity(); // prompt promise hangs forever
    r.advance(CAP);
    expect(r.state.locks).toBe(0);
    expect(r.c.hasExternalActivity).toBe(false);
    r.c.onAppState("background");
    expect(r.state.locks).toBe(1);
  });

  it("a background that starts after the cap is not exempt", () => {
    const r = rig();
    r.c.beginExternalActivity();
    r.advanceFrozen(CAP + 1); // no timer ran
    r.c.onAppState("background");
    expect(r.state.locks).toBe(1);
  });

  it("a custom shorter cap is honoured; a huge one is clamped to the ceiling", () => {
    const short = rig();
    short.c.beginExternalActivity({ maxMs: 5_000 });
    short.c.onAppState("background");
    short.advanceFrozen(5_001);
    short.c.onAppState("active");
    expect(short.state.locks).toBe(1);

    const huge = rig();
    huge.c.beginExternalActivity({ maxMs: 10 * 60_000 });
    huge.c.onAppState("background");
    huge.advance(EXTERNAL_ACTIVITY_CEILING_MS);
    expect(huge.state.locks).toBe(1);

    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const r = rig();
      r.c.beginExternalActivity({ maxMs: bad });
      r.c.onAppState("background");
      r.advance(CAP);
      expect(r.state.locks).toBe(1); // invalid asks fall back to the default 30 s cap
    }
  });

  it("a reboot between background and return locks", () => {
    const r = rig();
    r.c.beginExternalActivity();
    r.c.onAppState("background");
    r.clock.t = { mono: r.clock.t.mono + 100, bootId: `other-${crypto.randomUUID()}` };
    r.c.onAppState("active");
    expect(r.state.locks).toBe(1);
  });

  it("a clock that moved backwards locks", () => {
    const r = rig();
    r.c.beginExternalActivity();
    r.c.onAppState("background");
    r.clock.t = { ...r.clock.t, mono: r.clock.t.mono - 10 };
    r.c.onAppState("active");
    expect(r.state.locks).toBe(1);
  });
});

describe("with a timeout longer than Immediately", () => {
  it("an exempted trip within the cap does not lock; over the cap locks; the normal timeout still applies", () => {
    const ok = rig({ timeoutMs: 60_000 });
    ok.c.beginExternalActivity();
    ok.c.onAppState("background");
    ok.advanceFrozen(10_000);
    ok.c.onAppState("active");
    expect(ok.state.locks).toBe(0);

    const late = rig({ timeoutMs: 60_000 });
    late.c.beginExternalActivity();
    late.c.onAppState("background");
    late.advanceFrozen(CAP + 1);
    late.c.onAppState("active");
    expect(late.state.locks).toBe(1);

    const after = rig({ timeoutMs: 60_000 });
    const settle = after.c.beginExternalActivity()!;
    after.c.onAppState("background");
    after.c.onAppState("active");
    settle();
    after.advance(EXTERNAL_ACTIVITY_MARGIN_MS);
    after.c.onAppState("background"); // a real background: normal 60 s rule
    after.advanceFrozen(60_000);
    after.c.onAppState("active");
    expect(after.state.locks).toBe(1);
  });
});

describe("(g) independent of the isSuppressed counter", () => {
  it("a suppressed background (biometric prompt) neither locks nor uses up the exemption", () => {
    const r = rig();
    r.c.beginExternalActivity();
    r.state.suppressed = true;
    r.c.onAppState("background");
    r.c.onAppState("active");
    r.state.suppressed = false;
    expect(r.state.locks).toBe(0);
    // The exemption is still unused: the prompt's own background is still covered.
    r.c.onAppState("background");
    expect(r.state.locks).toBe(0);
    r.c.onAppState("active");
    r.c.onAppState("background"); // third trip: locks
    expect(r.state.locks).toBe(1);
  });

  it("ending the exemption does not release or change the suppression", () => {
    const r = rig();
    const settle = r.c.beginExternalActivity()!;
    r.state.suppressed = true;
    settle();
    r.advance(EXTERNAL_ACTIVITY_MARGIN_MS);
    expect(r.state.suppressed).toBe(true);
    r.c.onAppState("background");
    expect(r.state.locks).toBe(0); // still the other mechanism's decision
    r.state.suppressed = false;
    r.c.onAppState("active");
    expect(r.state.locks).toBe(0);
  });

  it("without an exemption, the suppression behaves exactly as before", () => {
    const r = rig();
    r.state.suppressed = true;
    r.c.onAppState("background");
    r.c.onAppState("active");
    expect(r.state.locks).toBe(0);
    r.state.suppressed = false;
    r.c.onAppState("background");
    expect(r.state.locks).toBe(1);
  });
});

describe("(b) withExternalActivityLockExemption", () => {
  function host(r: ReturnType<typeof rig>) {
    setExternalActivityHost(r.c);
    return () => clearExternalActivityHost(r.c);
  }

  it("runs fn without any host (nothing registered): no exemption, result returned", async () => {
    setExternalActivityHost(null);
    await expect(withExternalActivityLockExemption(async () => 42)).resolves.toBe(42);
  });

  it("while locked fn still runs, but no exemption exists", async () => {
    const r = rig({ unlocked: false });
    const off = host(r);
    try {
      let sawExemption = true;
      const value = await withExternalActivityLockExemption(async () => {
        sawExemption = r.c.hasExternalActivity;
        return "ran";
      });
      expect(value).toBe("ran");
      expect(sawExemption).toBe(false);
    } finally {
      off();
    }
  });

  it("holds the exemption while fn runs and releases it in finally, even when fn throws or is cancelled", async () => {
    const r = rig();
    const off = host(r);
    try {
      let during = false;
      await expect(
        withExternalActivityLockExemption(async () => {
          during = r.c.hasExternalActivity;
          r.c.onAppState("background");
          r.c.onAppState("active");
          throw new Error("user cancelled the prompt");
        }),
      ).rejects.toThrow("user cancelled");
      expect(during).toBe(true);
      expect(r.state.locks).toBe(0);
      r.advance(EXTERNAL_ACTIVITY_MARGIN_MS);
      expect(r.c.hasExternalActivity).toBe(false);
      r.c.onAppState("background");
      expect(r.state.locks).toBe(1);
    } finally {
      off();
    }
  });

  it("a synchronous throw in fn also releases it", async () => {
    const r = rig();
    const off = host(r);
    try {
      await expect(
        withExternalActivityLockExemption(() => {
          throw new Error("sync boom");
        }),
      ).rejects.toThrow("sync boom");
      r.advance(EXTERNAL_ACTIVITY_MARGIN_MS);
      expect(r.c.hasExternalActivity).toBe(false);
    } finally {
      off();
    }
  });

  it("asks the host for the default 30 s cap, or the caller's maxMs", async () => {
    const calls: (number | undefined)[] = [];
    const fake = {
      beginExternalActivity: (o?: { maxMs?: number }) => {
        calls.push(o?.maxMs);
        return () => undefined;
      },
    };
    setExternalActivityHost(fake);
    try {
      await withExternalActivityLockExemption(async () => 1);
      await withExternalActivityLockExemption(async () => 1, { maxMs: 7_000 });
    } finally {
      clearExternalActivityHost(fake);
    }
    expect(calls).toEqual([30_000, 7_000]);
  });

  it("clearExternalActivityHost only removes the host that is registered", async () => {
    const a = rig();
    const b = rig();
    setExternalActivityHost(a.c);
    clearExternalActivityHost(b.c); // not the current host: ignored
    let seen = false;
    await withExternalActivityLockExemption(async () => {
      seen = a.c.hasExternalActivity;
    });
    expect(seen).toBe(true);
    a.advance(EXTERNAL_ACTIVITY_MARGIN_MS); // the first exemption has ended
    clearExternalActivityHost(a.c);
    seen = true;
    await withExternalActivityLockExemption(async () => {
      seen = a.c.hasExternalActivity;
    });
    expect(seen).toBe(false);
  });
});
