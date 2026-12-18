/**
 * Round 4: short tags that bind a backup file or a link / history QR code to one server, without
 * revealing the server id itself.
 */
import { sha256 } from "@noble/hashes/sha2.js";

import { bytesToBase64Url } from "@/lib/crypto/encoding";

const enc = new TextEncoder();

function tag(label: string, serverId: string): string {
  const l = enc.encode(label);
  const s = enc.encode(serverId.toLowerCase());
  const m = new Uint8Array(l.length + s.length);
  m.set(l);
  m.set(s, l.length);
  return bytesToBase64Url(sha256(m).slice(0, 16));
}

export const backupServerTag = (serverId: string): string => tag("gdot/backup/srv/v1", serverId);
export const qrServerTag = (serverId: string): string => tag("gdot/qr/srv/v1", serverId);

/** 16 bytes base64url without padding. */
export const SERVER_TAG_RE = /^[A-Za-z0-9_-]{22}$/;
