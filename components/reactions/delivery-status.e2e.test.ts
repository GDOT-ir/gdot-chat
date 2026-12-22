import { describe, expect, it } from "vitest";

import {
  deliveryIndicatorForStatus,
  deliveryTicksForStatus,
} from "@/components/reactions/delivery-status";

/**
 * E2E-style UI contract: outgoing status progression maps cleanly to ticks & tones.
 */
describe("delivery ticks UI contract", () => {
  it("progresses pending -> sent -> delivered -> read without regressions", () => {
    const statuses = ["pending", "sent", "delivered", "read"] as const;
    const indicators = statuses.map((s) => deliveryIndicatorForStatus(true, s));
    expect(indicators.map((i) => i.text)).toEqual([" ◷", " ✓", " ✓✓", " ✓✓"]);
    expect(indicators.map((i) => i.tone)).toEqual(["pending", "default", "default", "read"]);
    expect(deliveryTicksForStatus(true, "read")).toBe(" ✓✓");
  });
});
