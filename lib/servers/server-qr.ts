/**
 * Round 4: the server QR code / link an operator publishes for a new profile.
 *
 *   gdot-server:v1:<base64url(JSON)>   JSON = { u, n?, p: [pins], b?: [backup pins], m?: "leaf",
 *                                              k?: KT public key, o?: login origin, s?: server id }
 *
 * The phone still connects with these pins and shows their fingerprints before saving.
 */
import { base64UrlToBytes, bytesToBase64Url } from "@/lib/crypto/encoding";

import { MAX_PINS, normalizeBaseUrl, parsePin, ProfileError, type KtWitnessConfig, type PinMode } from "./profile-types";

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
  ktWitnesses?: KtWitnessConfig[];
  ktWitnessQuorum?: number;
  loginOrigin: string | null;
  serverId: string | null;
};

export function encodeServerQr(d: ServerQrData): string {
  const o: Record<string, unknown> = { u: d.baseUrl, p: d.pins };
  if (d.name) o.n = d.name;
  if (d.backupPins.length) o.b = d.backupPins;
  if (d.pinMode === "leaf") o.m = "leaf";
  if (d.ktPublicKey) o.k = d.ktPublicKey;
  if (d.ktWitnesses && d.ktWitnesses.length > 0) o.w = d.ktWitnesses.map((x) => [x.id, x.publicKey]);
  if (typeof d.ktWitnessQuorum === "number" && d.ktWitnessQuorum > 0) o.wq = d.ktWitnessQuorum;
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
  const ktWitnesses: KtWitnessConfig[] = [];
  if (Array.isArray(o.w)) {
    for (const item of o.w.slice(0, 16)) {
      if (Array.isArray(item) && item.length === 2 && typeof item[0] === "string" && typeof item[1] === "string" && item[0].trim() && item[1].trim()) {
        ktWitnesses.push({ id: item[0].trim().slice(0, 128), publicKey: item[1].trim().slice(0, 100) });
      }
    }
  }
  const ktWitnessQuorum = typeof o.wq === "number" && Number.isSafeInteger(o.wq)
    ? Math.max(0, Math.min(o.wq, ktWitnesses.length))
    : ktWitnesses.length;
  return {
    baseUrl,
    name: str(o.n, 40),
    pins,
    backupPins,
    pinMode: o.m === "leaf" ? "leaf" : "anchor",
    ktPublicKey: str(o.k, 100),
    senderCertPublicKey: str(o.sc, 100),
    ktWitnesses,
    ktWitnessQuorum,
    loginOrigin: str(o.o, 100),
    serverId: str(o.s, 64)?.toLowerCase() ?? null,
  };
}
