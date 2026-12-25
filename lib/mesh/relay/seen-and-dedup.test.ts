import { describe, expect, it } from "vitest";
import { InMemorySeenTracker, SentToPeerTracker, shouldSkipIncomingMessage } from "./seen-and-dedup";

describe("mesh seen and dedup helpers", () => {
  it("tracks per-peer sent envelopes and filters unsent items", () => {
    const tracker = new SentToPeerTracker();
    tracker.mark("peer-a", "env-1");
    expect(tracker.has("peer-a", "env-1")).toBe(true);
    expect(tracker.has("peer-b", "env-1")).toBe(false);

    const items = [{ envelopeId: "env-1" }, { envelopeId: "env-2" }];
    expect(tracker.filterUnsent("peer-a", items)).toEqual([{ envelopeId: "env-2" }]);
    expect(tracker.filterUnsent("peer-b", items)).toEqual(items);

    tracker.clearPeer("peer-a");
    expect(tracker.has("peer-a", "env-1")).toBe(false);
    tracker.mark("peer-b", "env-2");
    tracker.clearAll();
    expect(tracker.has("peer-b", "env-2")).toBe(false);
  });

  it("expires seen envelopes deterministically", () => {
    const seen = new InMemorySeenTracker();
    seen.markSeen("e1", 1000);
    seen.markSeen("e2", 5000);
    expect(seen.hasSeen("e1", 999)).toBe(true);
    expect(seen.hasSeen("e1", 1000)).toBe(false);
    expect(seen.size()).toBe(1);
    expect(seen.purgeExpired(6000)).toBe(1);
    expect(seen.size()).toBe(0);
  });

  it("decides duplicate vs tombstoned skips", () => {
    expect(shouldSkipIncomingMessage({ alreadyStored: true, tombstoned: false })).toEqual({
      skip: true,
      reason: "duplicate",
    });
    expect(shouldSkipIncomingMessage({ alreadyStored: false, tombstoned: true })).toEqual({
      skip: true,
      reason: "tombstoned",
    });
    expect(shouldSkipIncomingMessage({ alreadyStored: false, tombstoned: false })).toEqual({
      skip: false,
    });
  });
});
