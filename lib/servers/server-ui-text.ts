/**
 * Round 4 — plain-language text for server trust states (shared by screens and tests).
 */
import { parsePin, type ServerProfile } from "./profile-types";
import { isServerQr, parseServerQr } from "./server-qr";

import { t } from "@/lib/i18n";
export function trustLabel(p: Pick<ServerProfile, "trustMode" | "pinMode">): string {
  switch (p.trustMode) {
    case "pinned":
      return p.pinMode === "leaf" ? "Confirmed (server's own certificate — update the code when the certificate changes)" : "Confirmed (certificate issuer)";
    case "unconfirmed":
      return "Not confirmed yet — check the server's security code";
    case "system":
      return "Not confirmed (development only)";
    case "dev-http":
      return "Not encrypted (http, development only)";
  }
}

/** The certificate to pin by default: the top CA of the chain the server sent (never the leaf). */
export function defaultAnchorIndex(chain: readonly { isCa: boolean }[]): number {
  for (let i = chain.length - 1; i >= 1; i--) if (chain[i]!.isCa) return i;
  return 0;
}

export const LEAF_MODE_WARNING =
  t("leafWarning");

export const SERVER_CHANGED_TEXT =
  t("trustGate.serverChanged");

export const PIN_MISMATCH_TEXT =
  t("trustGate.pinMismatch");

/** A scanned pin code: a plain pin, or a server code whose first pin is taken. */
export function pinFromScan(text: string): string {
  return isServerQr(text) ? (parseServerQr(text).pins[0] ?? "") : parsePin(text);
}
