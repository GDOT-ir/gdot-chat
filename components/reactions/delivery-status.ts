export type DeliveryTickTone = "none" | "pending" | "waiting" | "default" | "read" | "failed";

export type DeliveryIndicator = {
  text: string;
  tone: DeliveryTickTone;
  label: string;
};

const EMPTY_INDICATOR: DeliveryIndicator = {
  text: "",
  tone: "none",
  label: "",
};

/**
 * Signal-style mutual privacy: when read receipts are disabled, do not render
 * incoming 1:1 "read" receipts as seen (downgrade display to "delivered").
 */
export function effectiveDeliveryStatus(
  deliveryStatus: string | undefined,
  showReadReceipts: boolean,
): string | undefined {
  if (!showReadReceipts && deliveryStatus === "read") return "delivered";
  return deliveryStatus;
}

/** Structured outgoing delivery indicator shown next to message time. */
export function deliveryIndicatorForStatus(
  isMine: boolean,
  deliveryStatus: string | undefined,
): DeliveryIndicator {
  if (!isMine || !deliveryStatus) return EMPTY_INDICATOR;
  if (
    deliveryStatus === "pending" ||
    deliveryStatus === "sending" ||
    deliveryStatus === "uploading"
  ) {
    return { text: " ◷", tone: "pending", label: "Sending" };
  }
  if (deliveryStatus === "sent") {
    return { text: " ✓", tone: "default", label: "Sent" };
  }
  if (deliveryStatus === "delivered") {
    return { text: " ✓✓", tone: "default", label: "Delivered" };
  }
  if (deliveryStatus === "read") {
    return { text: " ✓✓", tone: "read", label: "Read" };
  }
  if (deliveryStatus === "waiting_for_group_key" || deliveryStatus === "waiting_for_peer_key") {
    return { text: " ◷ Waiting for secure delivery", tone: "waiting", label: "Waiting for secure delivery" };
  }
  if (deliveryStatus === "failed") {
    return { text: " !", tone: "failed", label: "Failed to send" };
  }
  return EMPTY_INDICATOR;
}

/** Compact glyph rendered inside the fixed-width delivery-status slot. */
export function deliveryGlyphForStatus(
  isMine: boolean,
  deliveryStatus: string | undefined,
): string {
  const indicator = deliveryIndicatorForStatus(isMine, deliveryStatus);
  return indicator.tone === "waiting" ? "◷" : indicator.text.trim();
}

/** Pure outgoing delivery ticks shown next to message time. */
export function deliveryTicksForStatus(
  isMine: boolean,
  deliveryStatus: string | undefined,
): string {
  return deliveryIndicatorForStatus(isMine, deliveryStatus).text;
}

/** Round 8: subtle label shown on bubbles delivered over phone-to-phone mesh. */
export function deliveryTransportBadgeLabel(
  deliveryTransport: "server" | "mesh" | string | undefined,
): string {
  return deliveryTransport === "mesh" ? "Mesh" : "";
}
