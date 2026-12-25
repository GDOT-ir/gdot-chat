import { sha256 } from "@noble/hashes/sha256";
import { base64UrlToBytes, bytesToBase64Url } from "@/lib/crypto/encoding";
import { isOtherServerTag, OTHER_SERVER_QR_TEXT, qrTagFor, splitVersionedQr } from "@/lib/servers/qr-binding";
import { concatBytes, utf8, uuidToBytes } from "../bytes";
import { HW_LEVEL_CODES, type HwLevel } from "../types";
import { DeviceLinkError, LINK_QR_PREFIX, LINK_QR_PREFIX_V2, type LinkQr } from "./types";

const FINGERPRINT_DOMAIN = utf8("gdot/link-fp/v1");
const FINGERPRINT_LEN = 16;
const MAX_QR_NAME_BYTES = 64;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Round 4: with a server id the code is v2 (server tag); without, v1 as before. */
export function encodeLinkQr(q: LinkQr, serverId?: string | null): string {
  const parts = [q.linkId, bytesToBase64Url(q.secret), bytesToBase64Url(q.ephemeralPublic), bytesToBase64Url(q.fingerprint)];
  if (q.name) {
    let name = utf8(q.name.trim());
    if (name.length > MAX_QR_NAME_BYTES) name = name.slice(0, MAX_QR_NAME_BYTES);
    if (name.length) parts.push(bytesToBase64Url(name));
  }
  const tag = qrTagFor(serverId);
  return tag ? LINK_QR_PREFIX_V2 + tag + ":" + parts.join(":") : LINK_QR_PREFIX + parts.join(":");
}

export function parseLinkQr(text: string, serverId?: string | null): LinkQr {
  const bad = (why: string) => new DeviceLinkError("BAD_QR", `This is not a Gdot link code (${why}).`);
  if (typeof text !== "string") throw bad("prefix");
  const v = splitVersionedQr(text, "gdot-link");
  if (!v) throw bad("prefix");
  if (isOtherServerTag(v.tag, serverId)) throw new DeviceLinkError("BAD_QR", OTHER_SERVER_QR_TEXT);
  const parts = v.body.split(":");
  if (parts.length !== 4 && parts.length !== 5) throw bad("fields");
  const [linkId, s, e, f, n] = parts as [string, string, string, string, string | undefined];
  if (!UUID_RE.test(linkId.toLowerCase())) throw bad("link id");
  let secret: Uint8Array, eph: Uint8Array, fp: Uint8Array;
  let name: string | null = null;
  try {
    secret = base64UrlToBytes(s);
    eph = base64UrlToBytes(e);
    fp = base64UrlToBytes(f);
    if (n) {
      const raw = base64UrlToBytes(n);
      if (raw.length > MAX_QR_NAME_BYTES) throw new Error("name");
      name = new TextDecoder("utf-8", { fatal: true }).decode(raw).trim() || null;
    }
  } catch {
    throw bad("encoding");
  }
  if (secret.length !== 32 || eph.length !== 32 || fp.length !== FINGERPRINT_LEN) throw bad("lengths");
  return { linkId: linkId.toLowerCase(), secret, ephemeralPublic: eph, fingerprint: fp, name };
}

/** H(domain ‖ deviceId ‖ identityKey ‖ dskPublic ‖ hwLevel ‖ ephPub), truncated to 16 bytes. */
export function linkFingerprint(k: { deviceId: string; identityKey: Uint8Array; dskPublic: Uint8Array; hwLevel: HwLevel; ephemeralPublic: Uint8Array }): Uint8Array {
  return sha256(
    concatBytes(FINGERPRINT_DOMAIN, uuidToBytes(k.deviceId), k.identityKey, k.dskPublic, new Uint8Array([HW_LEVEL_CODES[k.hwLevel]]), k.ephemeralPublic),
  ).slice(0, FINGERPRINT_LEN);
}

/** Short human code both screens show ("1234 5678"), derived from the fingerprint. */
export function linkSafetyCode(fingerprint: Uint8Array): string {
  const n = ((fingerprint[0]! << 24) | (fingerprint[1]! << 16) | (fingerprint[2]! << 8) | fingerprint[3]!) >>> 0;
  const s = String(n % 100_000_000).padStart(8, "0");
  return `${s.slice(0, 4)} ${s.slice(4)}`;
}
