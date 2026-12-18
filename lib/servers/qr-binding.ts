/**
 * Round 4: link and chat-history QR codes carry a short tag of the server they belong to (v2), so
 * a phone signed in on another server refuses them with a clear message instead of failing later.
 * v1 codes (no tag) still work. A code is tagged only when this phone knows its server's id.
 */
import { activeProfile } from "./active-profile";
import { qrServerTag, SERVER_TAG_RE } from "./server-tag";

export function currentServerIdForQr(): string | null {
  try {
    return activeProfile().serverId;
  } catch {
    return null;
  }
}

/** "v2:{tag}:" body prefix for this server, or null (encode v1). */
export function qrTagFor(serverId: string | null | undefined): string | null {
  return serverId ? qrServerTag(serverId) : null;
}

export type QrServerCheck = { body: string; tag: string | null };

/**
 * Split a code's body after "<kind>:": "v1:<parts>" or "v2:<tag>:<parts>". Returns null when the
 * version is unknown. A tag that does not match this server's id is reported via `mismatch`.
 */
export function splitVersionedQr(text: string, kind: string): (QrServerCheck & { version: 1 | 2 }) | null {
  const p1 = kind + ":v1:";
  const p2 = kind + ":v2:";
  if (text.startsWith(p1)) return { version: 1, body: text.slice(p1.length), tag: null };
  if (text.startsWith(p2)) {
    const rest = text.slice(p2.length);
    const i = rest.indexOf(":");
    if (i < 0) return null;
    const tag = rest.slice(0, i);
    if (!SERVER_TAG_RE.test(tag)) return null;
    return { version: 2, body: rest.slice(i + 1), tag };
  }
  return null;
}

/** True when the code's tag belongs to another server than `serverId` (unknown own id: accepted). */
export function isOtherServerTag(tag: string | null, serverId: string | null | undefined): boolean {
  if (!tag || !serverId) return false;
  return tag !== qrServerTag(serverId);
}

export const OTHER_SERVER_QR_TEXT = "This code is for an account on another server. Switch to that server in Settings → Servers first.";
