/**
 * Phase 3 round 4 — server profiles.
 *
 * A profile is one server this phone can use: its address, what this phone trusts about its TLS
 * certificate (SPKI pins), its key-transparency key and login origin, and a display name. Each
 * profile has its own account, keys, database and media; nothing is shared between profiles
 * except the app lock (one PIN for the whole phone).
 *
 * Pins are SHA-256 hashes of a certificate's SubjectPublicKeyInfo (DER), base64. In "anchor" mode
 * (default) a pin must match a CA certificate in the served chain (the project intermediate or
 * its backup); "leaf" mode (opt-in, for servers behind a public CA) matches the server
 * certificate itself and needs a pin change on every key renewal.
 */
import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";

export const DEFAULT_PROFILE_ID = "default";
export const PIN_BYTES = 32;
export const MAX_PROFILES = 8;
export const MAX_PINS = 8;
export const MAX_DISPLAY_NAME = 40;

export type PinMode = "anchor" | "leaf";
/**
 * pinned      — TLS must match the profile's pins (the only mode release builds connect with)
 * unconfirmed — https server whose pin the user has not confirmed yet (nothing connects)
 * system      — the OS trust list (dev builds only)
 * dev-http    — plain http, e.g. the dev API on port 5066 (dev builds only)
 */
export type TrustMode = "pinned" | "unconfirmed" | "system" | "dev-http";
export type PinSource = "build" | "qr" | "user" | "confirmed" | "rotation";

export type KtWitnessConfig = {
  id: string;
  publicKey: string;
};

export type SpkiPin = {
  /** base64 SHA-256 of the DER SubjectPublicKeyInfo. */
  sha256: string;
  label: string;
  source: PinSource;
  addedAt: number;
  /** A rotation retired this pin: it stops matching after this time (ms). */
  removeAfter?: number | null;
};

export type ServerProfile = {
  /** Local id (namespaces); "default" for the server this install started with. */
  id: string;
  displayName: string;
  /** https://host[:port][/prefix] — no trailing slash, no /v1. */
  baseUrl: string;
  /** The server's own stable id (GET /v1/server/info), learned on first contact; never changes. */
  serverId: string | null;
  pins: SpkiPin[];
  backupPins: SpkiPin[];
  pinMode: PinMode;
  trustMode: TrustMode;
  /** Highest pin-rotation statement sequence applied. */
  rotationSeq: number;
  ktPublicKey: string | null;
  /** Round 6: pinned Ed25519 public key (base64, 32 bytes) for gdot/sender-cert/v1. */
  senderCertPublicKey?: string | null;
  /** Round 7: pinned Curve25519 DJB public key (base64, 33 bytes 0x05-prefixed) for libsignal Sealed Sender trust root. */
  libSignalTrustRootPublicKey?: string | null;
  /** Round 6 Part 6b: pinned KT witnesses & required quorum M (0 = intranet / no witnesses). */
  ktWitnesses?: KtWitnessConfig[];
  ktWitnessQuorum?: number;
  loginOrigin: string;
  minClientVersion: string | null;
  /** Optional HTTPS links / contact advertised by this server operator (GET /v1/server/info). */
  privacyPolicyUrl?: string | null;
  termsUrl?: string | null;
  operatorContact?: string | null;
  createdAt: number;
  lastUsedAt: number;
  /** An account was created / linked / signed in on this profile (drives the login screen). */
  accountCreated: boolean;
};

export type ProfileRegistryState = {
  v: 1;
  activeId: string;
  profiles: ServerProfile[];
  /** Every profile id that ever had storage on this phone (the wipe-everything list). */
  knownIds: string[];
};

export class ProfileError extends Error {
  constructor(
    readonly code:
      | "BAD_URL"
      | "HTTPS_REQUIRED"
      | "BAD_PIN"
      | "NO_PINS"
      | "TOO_MANY"
      | "DUPLICATE"
      | "NOT_FOUND"
      | "BAD_QR"
      | "BAD_NAME",
    message: string,
  ) {
    super(message);
    this.name = "ProfileError";
  }
}

type ParsedUrl = { scheme: "http:" | "https:"; host: string; port: string; path: string; userinfo: boolean; query: boolean; hash: boolean };

/** Small strict http(s) URL parser (React Native's URL class is incomplete). */
export function parseHttpUrl(raw: string): ParsedUrl | null {
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/.exec(raw);
  if (!m) return null;
  const scheme = (m[1]!.toLowerCase() + ":") as ParsedUrl["scheme"];
  if (scheme !== "http:" && scheme !== "https:") return null;
  let authority = m[2]!;
  const userinfo = authority.includes("@");
  if (userinfo) authority = authority.slice(authority.lastIndexOf("@") + 1);
  let host: string;
  let port = "";
  const v6 = /^\[([0-9a-fA-F:.]+)\](?::(\d*))?$/.exec(authority);
  if (v6) {
    host = "[" + v6[1]!.toLowerCase() + "]";
    port = v6[2] ?? "";
  } else {
    const hp = /^([^:]*)(?::(\d*))?$/.exec(authority);
    if (!hp) return null;
    host = hp[1]!.toLowerCase();
    port = hp[2] ?? "";
  }
  if (!host || !/^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)$/.test(host)) return null;
  if (port && (Number(port) < 1 || Number(port) > 65535)) return null;
  if ((scheme === "https:" && port === "443") || (scheme === "http:" && port === "80")) port = "";
  return { scheme, host, port, path: m[3] ?? "", userinfo, query: !!m[4], hash: !!m[5] };
}

/**
 * Canonical base URL: lower-case scheme and host, no credentials / query / fragment, no trailing
 * slash and no trailing /v1 (the app adds it).
 */
export function normalizeBaseUrl(input: string): string {
  const raw = (input ?? "").trim();
  if (!raw || raw.length > 300) throw new ProfileError("BAD_URL", "Enter the server address, for example https://chat.example.org.");
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) && !/^https?:\/\//i.test(raw)) {
    throw new ProfileError("BAD_URL", "The address must start with https://.");
  }
  const u = parseHttpUrl(raw);
  if (!u) throw new ProfileError("BAD_URL", "This is not a valid server address.");
  if (u.userinfo) throw new ProfileError("BAD_URL", "The address must not contain a user name or password.");
  if (u.query || u.hash) throw new ProfileError("BAD_URL", "The address must not contain ? or #.");
  if (/[^A-Za-z0-9\-._~/%]/.test(u.path) || u.path.includes("/../") || u.path.endsWith("/..")) {
    throw new ProfileError("BAD_URL", "The address path is not valid.");
  }
  let path = u.path.replace(/\/+$/, "");
  path = path.replace(/\/v1$/i, "");
  return u.scheme + "//" + u.host + (u.port ? ":" + u.port : "") + path;
}

/** Release builds connect over https only; plain http is a dev-build convenience. */
export function checkUrlAllowed(baseUrl: string, opts: { dev: boolean }): void {
  if (!baseUrl.startsWith("https://") && !opts.dev) {
    throw new ProfileError("HTTPS_REQUIRED", "This app only connects to servers over https.");
  }
}

export function apiBaseUrlOf(p: Pick<ServerProfile, "baseUrl">): string {
  return p.baseUrl + "/v1";
}

export function hubUrlOf(p: Pick<ServerProfile, "baseUrl">): string {
  return p.baseUrl + "/hubs/messages";
}

export function notifyHubUrlOf(p: Pick<ServerProfile, "baseUrl">): string {
  return p.baseUrl + "/hubs/notify";
}

/** host and port (443 / 80 when not given) — the key of the native pin table. */
export function hostPortOf(baseUrl: string): { host: string; port: number } {
  const u = parseHttpUrl(baseUrl);
  if (!u) throw new ProfileError("BAD_URL", "This is not a valid server address.");
  const port = u.port ? Number(u.port) : u.scheme === "https:" ? 443 : 80;
  return { host: u.host.replace(/^\[|\]$/g, ""), port };
}

/** scheme://host:port — two URLs with the same origin talk to the same server. */
export function originOf(url: string): string {
  const u = parseHttpUrl(url);
  if (!u) throw new ProfileError("BAD_URL", "This is not a valid server address.");
  const { host, port } = hostPortOf(url);
  return u.scheme + "//" + host + ":" + port;
}

/**
 * Parse one pin as typed or pasted: "sha256/<base64>", plain base64, or 64 hex digits (spaces and
 * colons allowed). Returns the canonical base64 form.
 */
export function parsePin(text: string): string {
  let t = (text ?? "").trim();
  if (t.toLowerCase().startsWith("sha256/")) t = t.slice(7);
  const hex = t.replace(/[\s:]/g, "");
  let bytes: Uint8Array | null = null;
  if (/^[0-9a-fA-F]{64}$/.test(hex)) {
    bytes = new Uint8Array(32);
    for (let i = 0; i < 32; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  } else {
    const b = t.replace(/\s/g, "").replace(/-/g, "+").replace(/_/g, "/");
    if (/^[A-Za-z0-9+/]{43}=?$/.test(b)) {
      try {
        bytes = base64ToBytes(b.length === 43 ? b + "=" : b);
      } catch {
        bytes = null;
      }
    }
  }
  if (!bytes || bytes.length !== PIN_BYTES) {
    throw new ProfileError("BAD_PIN", "A pin is 32 bytes: 64 hex digits or 44 base64 characters (optionally starting with sha256/).");
  }
  return bytesToBase64(bytes);
}

/** Several pins separated by commas, semicolons or new lines (duplicates removed). */
export function parsePinList(text: string): string[] {
  const out: string[] = [];
  for (const part of (text ?? "").split(/[,;\n]+/)) {
    if (!part.trim()) continue;
    const p = parsePin(part);
    if (!out.includes(p)) out.push(p);
  }
  if (out.length > MAX_PINS) throw new ProfileError("TOO_MANY", "At most " + MAX_PINS + " pins.");
  return out;
}

/** Human-comparable fingerprint: 64 upper-case hex digits in groups of four. */
export function pinFingerprint(pinB64: string): string {
  const b = base64ToBytes(pinB64);
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("").toUpperCase();
  return hex.match(/.{1,4}/g)!.join(" ");
}

/** Pins that still match at `now` (a retired rotation pin keeps matching until removeAfter). */
export function effectivePins(p: Pick<ServerProfile, "pins" | "backupPins">, now: number): string[] {
  const out: string[] = [];
  for (const pin of [...p.pins, ...p.backupPins]) {
    if (pin.removeAfter != null && pin.removeAfter <= now) continue;
    if (!out.includes(pin.sha256)) out.push(pin.sha256);
  }
  return out;
}

export function cleanDisplayName(name: string, fallback: string): string {
  const n = (name ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, MAX_DISPLAY_NAME);
  return n || fallback;
}

export function newProfileId(): string {
  const b = new Uint8Array(16);
  globalThis.crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** Profile ids that may appear in file names / key names: "default" or 32 lower-case hex. */
export function isValidProfileId(id: unknown): id is string {
  return typeof id === "string" && (id === DEFAULT_PROFILE_ID || /^[0-9a-f]{32}$/.test(id));
}
