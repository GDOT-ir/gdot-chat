import { describe, expect, it } from "vitest";

import {
  DISAPPEARING_OPTIONS_SEC,
  incomingExpiresAt,
  isAllowedTtl,
  isNewerTimer,
  outgoingExpiresAt,
  timerSystemLine,
  tombstoneKeys,
  ttlChip,
  ttlLabel,
  UNREAD_CAP_MS,
} from "./timer-policy";

describe("timer policy", () => {
  it("offers Off, 5 min, 1 h, 8 h, 1 day, 1 week, 4 weeks (default Off)", () => {
    expect(DISAPPEARING_OPTIONS_SEC.map(ttlLabel)).toEqual(["Off", "5 minutes", "1 hour", "8 hours", "1 day", "1 week", "4 weeks"]);
    expect(DISAPPEARING_OPTIONS_SEC.map(ttlChip)).toEqual(["Off", "5m", "1h", "8h", "1d", "1w", "4w"]);
    expect(isAllowedTtl(0)).toBe(true);
    expect(isAllowedTtl(301)).toBe(false);
  });

  it("rev races: higher rev wins in any arrival order; equal rev → higher device id", () => {
    const a = { rev: 2, dev: "aaa" };
    const b = { rev: 3, dev: "000" };
    const c = { rev: 3, dev: "zzz" };
    const orders = [
      [a, b, c],
      [c, b, a],
      [b, a, c],
      [a, c, b],
    ];
    for (const order of orders) {
      let cur: { rev: number; dev: string } | null = null;
      for (const t of order) if (isNewerTimer(t, cur)) cur = t;
      expect(cur).toBe(c);
    }
    expect(isNewerTimer(a, a)).toBe(false);
  });

  it("outgoing starts on send; incoming on display, capped at 4 weeks after arrival", () => {
    expect(outgoingExpiresAt(1000, 60)).toBe(61_000);
    expect(incomingExpiresAt(1000, 60)).toBe(1000 + UNREAD_CAP_MS);
    expect(incomingExpiresAt(1000, 60, 5000)).toBe(65_000);
    expect(incomingExpiresAt(0, 28 * 86400, UNREAD_CAP_MS - 1)).toBe(UNREAD_CAP_MS);
  });

  it("system lines and tombstone keys", () => {
    expect(timerSystemLine("Alice", 86400)).toBe("Alice set messages to disappear after 1 day");
    expect(timerSystemLine("You", 0)).toBe("You turned off disappearing messages");
    expect(tombstoneKeys({ serverEnvelopeId: "e", clientId: "c" })).toEqual(["env:e", "cid:c"]);
    expect(tombstoneKeys({})).toEqual([]);
  });
});
