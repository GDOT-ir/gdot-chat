import { describe, expect, it } from "vitest";

import {
  deliveryIndicatorForStatus,
  deliveryTicksForStatus,
  deliveryTransportBadgeLabel,
  effectiveDeliveryStatus,
} from "@/components/reactions/delivery-status";

describe("delivery-status helpers (N4-14)", () => {
  it("returns empty indicator for peer messages or non-delivery statuses", () => {
    expect(deliveryTicksForStatus(false, "delivered")).toBe("");
    expect(deliveryTicksForStatus(false, "read")).toBe("");
    expect(deliveryTicksForStatus(true, undefined)).toBe("");
    expect(deliveryTicksForStatus(true, "available")).toBe("");
    expect(deliveryTicksForStatus(true, "downloading")).toBe("");
    expect(deliveryIndicatorForStatus(false, "read").tone).toBe("none");
  });

  it("distinguishes pending/uploading/sending, sent, delivered, read, and failed", () => {
    expect(deliveryIndicatorForStatus(true, "pending")).toEqual({
      text: " ◷",
      tone: "pending",
      label: "Sending",
    });
    expect(deliveryIndicatorForStatus(true, "sending").text).toBe(" ◷");
    expect(deliveryIndicatorForStatus(true, "uploading").text).toBe(" ◷");
    expect(deliveryIndicatorForStatus(true, "sent")).toEqual({
      text: " ✓",
      tone: "default",
      label: "Sent",
    });
    expect(deliveryIndicatorForStatus(true, "delivered")).toEqual({
      text: " ✓✓",
      tone: "default",
      label: "Delivered",
    });
    expect(deliveryIndicatorForStatus(true, "read")).toEqual({
      text: " ✓✓",
      tone: "read",
      label: "Read",
    });
    expect(deliveryIndicatorForStatus(true, "failed")).toEqual({
      text: " !",
      tone: "failed",
      label: "Failed to send",
    });
  });

  it("downgrades displayed read status to delivered when read receipts are disabled", () => {
    expect(effectiveDeliveryStatus("read", true)).toBe("read");
    expect(effectiveDeliveryStatus("read", false)).toBe("delivered");
    expect(effectiveDeliveryStatus("delivered", false)).toBe("delivered");
    expect(effectiveDeliveryStatus("sent", false)).toBe("sent");
  });

  it("labels mesh transport only", () => {
    expect(deliveryTransportBadgeLabel("mesh")).toBe("Nearby");
    expect(deliveryTransportBadgeLabel("server")).toBe("");
    expect(deliveryTransportBadgeLabel(undefined)).toBe("");
  });
});
