/**
 * Round 4: the running app's view of server profiles — the transport guard used by every request,
 * the native pin table, and the mapping of native pin failures to the trust gate.
 */
import { DevSettings, Platform } from "react-native";

import { activeProfile, profileRegistry } from "./active-profile";
import { reportTrustBlock } from "./pin-status";
import { hostPortOf, type ServerProfile } from "./profile-types";
import { installPinTable, lastPinFailure, nativePinningAvailable, nativeRestartApp, pinTableFor } from "./tls-pinning";
import { defaultDevFlag, guardTransport, PinMismatchError, type TransportContext } from "./transport-policy";

const candidates = new Map<string, ServerProfile>();

function allProfiles(): ServerProfile[] {
  let stored: ServerProfile[] = [];
  try {
    const r = profileRegistry();
    stored = r.list(r.readSync());
  } catch {
    stored = [];
  }
  const byId = new Map<string, ServerProfile>();
  // Later entries win: the active profile's in-memory copy over the stored one, candidates last.
  for (const p of [...stored, activeProfile(), ...candidates.values()]) byId.set(p.id, p);
  return [...byId.values()];
}

export function transportContext(): TransportContext {
  return {
    profiles: () => [activeProfile(), ...candidates.values()],
    dev: defaultDevFlag(),
    nativeAvailable: nativePinningAvailable,
    platform: Platform.OS,
  };
}

/** Push every profile's pins (and any candidate being added) to the native layer. */
export function syncPinTable(now: number = Date.now()): boolean {
  return installPinTable(pinTableFor(allProfiles(), now));
}

/** A profile being added: its pins are enforced for the check request before it is saved. */
export function registerCandidate(p: ServerProfile): void {
  candidates.set(p.id, p);
  syncPinTable();
}

export function clearCandidate(id: string): void {
  if (candidates.delete(id)) syncPinTable();
}

let pinsInstalled = false;

/** Called by httpFetch / SignalR before connecting. */
export function beforeRequest(url: string): void {
  // The native pin table is filled before the very first connection of this runtime.
  if (!pinsInstalled) {
    pinsInstalled = true;
    syncPinTable();
  }
  guardTransport(url, transportContext(), activeProfile().baseUrl || null);
}

/**
 * Called after a network error: a fresh native pin failure for this host becomes a
 * PinMismatchError (and blocks the active profile in the UI); anything else is left alone.
 */
export function pinErrorFor(url: string): PinMismatchError | null {
  if (!nativePinningAvailable()) return null;
  let host: string;
  try {
    host = hostPortOf(url).host;
  } catch {
    return null;
  }
  const f = lastPinFailure(host);
  if (!f) return null;
  const err = new PinMismatchError(host, f.chainPins);
  try {
    if (activeProfile().baseUrl && hostPortOf(activeProfile().baseUrl).host === host && !candidates.size) {
      reportTrustBlock({ code: "PIN_MISMATCH", mismatch: { host, seenPins: f.chainPins, at: f.at, reason: f.reason } });
    }
  } catch {
    /* ignore */
  }
  return err;
}

/** Restart the JS runtime after the active profile changed. False → ask the user to reopen the app. */
export function restartApp(): boolean {
  if (nativeRestartApp()) return true;
  if (defaultDevFlag() && DevSettings && typeof DevSettings.reload === "function") {
    DevSettings.reload("Server profile changed");
    return true;
  }
  return false;
}
