/**
 * Round 4: JS side of native certificate pinning (modules/gdot-tls-pinning).
 *
 * The native module enforces the pins inside OkHttp (Android: every fetch/XHR and the SignalR
 * WebSocket) and URLSession (iOS — built, not yet verified on an iPhone). JS cannot see
 * certificates, so it only keeps the pin table up to date and turns native failures into a
 * PIN_MISMATCH state the UI can show.
 */
import realNative, { type GdotTlsPinningNative, type NativePinEntry, type NativePinFailure, type NativeProbeResult } from "gdot-tls-pinning";

import { effectivePins, hostPortOf, type ServerProfile } from "./profile-types";

let native: GdotTlsPinningNative | null = realNative;

/** Tests: inject a fake native module (or null). */
export function setNativePinningForTests(n: GdotTlsPinningNative | null): void {
  native = n;
}

export function nativePinningAvailable(): boolean {
  return native !== null;
}

export function nativePlatformStatus(): string {
  try {
    return native?.platformStatus() ?? "missing";
  } catch {
    return "missing";
  }
}

/**
 * The pin table for these profiles. Pinned profiles get their live pins; an unconfirmed https
 * profile gets an empty set (the native layer then refuses every connection to it). dev-http and
 * system profiles are not in the table.
 */
export function pinTableFor(profiles: ServerProfile[], now: number): NativePinEntry[] {
  const out: NativePinEntry[] = [];
  for (const p of profiles) {
    if (!p.baseUrl.startsWith("https://")) continue;
    if (p.trustMode !== "pinned" && p.trustMode !== "unconfirmed") continue;
    const { host, port } = hostPortOf(p.baseUrl);
    const pins = p.trustMode === "pinned" ? effectivePins(p, now) : [];
    const existing = out.find((e) => e.host === host && e.port === port);
    if (existing) {
      // Two profiles on one host: the stricter (intersection) would lock one out; keep the union
      // only when both are pinned the same way, else refuse (empty set).
      existing.pins = existing.mode === p.pinMode ? [...new Set([...existing.pins, ...pins])] : [];
    } else out.push({ host, port, pins, mode: p.pinMode });
  }
  return out;
}

/** Push the table to the native layer. False when the module is missing. */
export function installPinTable(entries: NativePinEntry[]): boolean {
  if (!native) return false;
  native.setPins(JSON.stringify(entries));
  return true;
}

export function lastPinFailure(host: string, now: number = Date.now(), maxAgeMs = 30_000): NativePinFailure | null {
  if (!native) return null;
  try {
    const raw = native.lastFailure(host.toLowerCase());
    if (!raw) return null;
    const f = JSON.parse(raw) as NativePinFailure;
    if (typeof f?.at !== "number" || now - f.at > maxAgeMs) return null;
    return { ...f, chainPins: Array.isArray(f.chainPins) ? (f.chainPins as unknown[]).filter((x): x is string => typeof x === "string").slice(0, 8) : [] };
  } catch {
    return null;
  }
}

/** Read a server's certificate chain without trusting it (one-time fingerprint confirmation). */
export async function probeServer(baseUrl: string): Promise<NativeProbeResult> {
  if (!native) throw Object.assign(new Error("This build of the app cannot check server certificates. Update the app."), { code: "PINNING_UNAVAILABLE" });
  const { host, port } = hostPortOf(baseUrl);
  const r = JSON.parse(await native.probe(host, port)) as NativeProbeResult;
  if (!r || !Array.isArray(r.chain) || r.chain.length === 0) throw new Error("The server did not present a certificate.");
  return { chain: r.chain.slice(0, 6) };
}

/** Restart the JS runtime; false when this build cannot (the user must reopen the app). */
export function nativeRestartApp(): boolean {
  if (!native) return false;
  const result = native.restartApp();
  return result !== false;
}
