/** Pure outgoing delivery ticks shown next to message time. */
export function deliveryTicksForStatus(
  isMine: boolean,
  deliveryStatus: string | undefined,
): string {
  if (!isMine || !deliveryStatus) return "";
  if (deliveryStatus === "delivered") return " ✓✓";
  if (
    deliveryStatus === "sent" ||
    deliveryStatus === "pending" ||
    deliveryStatus === "sending"
  )
    return " ✓";
  if (deliveryStatus === "failed") return " !";
  return "";
}

/** Round 8: subtle label shown on bubbles delivered over phone-to-phone mesh. */
export function deliveryTransportBadgeLabel(
  deliveryTransport: "server" | "mesh" | string | undefined,
): string {
  return deliveryTransport === "mesh" ? "Mesh" : "";
}
