/**
 * Round 4: the server QR code / link an operator publishes for a new profile.
 *
 *   gdot-server:v1:<base64url(JSON)>   JSON = { u, n?, p: [pins], b?: [backup pins], m?: "leaf",
 *                                              k?: KT public key, o?: login origin, s?: server id }
 *
 * The phone still connects with these pins and shows their fingerprints before saving.
 */
import { base64UrlToBytes, bytesToBase64Url } from "@/lib/crypto/encoding";

import { MAX_PINS, normalizeBaseUrl, parsePin, ProfileError, type PinMode } from "./profile-types";

export const SERVER_QR_PREFIX = "gdot-server:v1:";
const MAX_QR_CHARS = 2000;

export type ServerQrData = {
  baseUrl: string;
  name: string | null;
  pins: string[];
  backupPins: string[];
  pinMode: PinMode;
  ktPublicKey: string | null;
  senderCertPublicKey?: string | null;
  loginOrigin: string | null;
  serverId: string | null;
};

export function encodeServerQr(d: ServerQrData): string {
  const o: Record<string, unknown> = { u: d.baseUrl, p: d.pins };
  if (d.name) o.n = d.name;
  if (d.backupPins.length) o.b = d.backupPins;
  if (d.pinMode === "leaf") o.m = "leaf";
  if (d.ktPublicKey) o.k = d.ktPublicKey;
  if (d.loginOrigin) o.o = d.loginOrigin;
  if (d.serverId) o.s = d.serverId;
  return SERVER_QR_PREFIX + bytesToBase64Url(new TextEncoder().encode(JSON.stringify(o)));
}

export function isServerQr(text: string): boolean {
  return typeof text === "string" && text.trim().startsWith(SERVER_QR_PREFIX);
}

export function parseServerQr(text: string): ServerQrData {
  const bad = (why: string) => new ProfileError("BAD_QR", "This is not a valid server code (" + why + ").");
  const t = (text ?? "").trim();
  if (!t.startsWith(SERVER_QR_PREFIX)) throw bad("prefix");
  if (t.length > MAX_QR_CHARS) throw bad("too long");
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(base64UrlToBytes(t.slice(SERVER_QR_PREFIX.length)))) as Record<string, unknown>;
  } catch {
    throw bad("encoding");
  }
  if (!o || typeof o !== "object" || typeof o.u !== "string") throw bad("address");
  const baseUrl = normalizeBaseUrl(o.u);
  const list = (v: unknown, name: string): string[] => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.length > MAX_PINS) throw bad(name);
    const out: string[] = [];
    for (const x of v) {
      const p = parsePin(String(x));
      if (!out.includes(p)) out.push(p);
    }
    return out;
  };
  const pins = list(o.p, "pins");
  const backupPins = list(o.b, "backup pins").filter((p) => !pins.includes(p));
  if (baseUrl.startsWith("https://") && pins.length === 0) throw bad("no pins");
  const str = (v: unknown, max: number) => (typeof v === "string" && v.length > 0 && v.length <= max ? v : null);
  return {
    baseUrl,
    name: str(o.n, 40),
    pins,
    backupPins,
    pinMode: o.m === "leaf" ? "leaf" : "anchor",
    ktPublicKey: str(o.k, 100),
    senderCertPublicKey: str(o.sc, 100),
    loginOrigin: str(o.o, 100),
    serverId: str(o.s, 64)?.toLowerCase() ?? null,
  };
}
