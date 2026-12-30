/**
 * Round 4 — plain-language text for server trust states (shared by screens and tests).
 */
import { parsePin, type ServerProfile } from "./profile-types";
import { isServerQr, parseServerQr } from "./server-qr";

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
  "Leaf pinning trusts only the server's current certificate. Servers that use a public certificate authority (such as Let's Encrypt) get a new certificate every few weeks — then this phone refuses to connect until you enter the new pin. Use it only if the server's admin publishes each new pin.";

export const SERVER_CHANGED_TEXT =
  "This address now answers as a different server. Your chats on this phone belong to the old one, so the app will not use them with this server. Someone may be redirecting your connection, or the server was replaced. Ask the server's admin.";

export const PIN_MISMATCH_TEXT =
  "The server presented a certificate this phone does not trust. Someone may be intercepting your connection — or the server's admin changed its certificate without a signed update. Nothing was sent.";

/** A scanned pin code: a plain pin, or a server code whose first pin is taken. */
export function pinFromScan(text: string): string {
  return isServerQr(text) ? (parseServerQr(text).pins[0] ?? "") : parsePin(text);
}
