/**
 * Phase 2 round 3 (D4): wipe after the Nth wrong app PIN.
 *
 * KekManager destroys the local DB key first (offline, instant), then calls the handler wired
 * here: the existing destructive sign-out (DB, KEK/H wraps, hardware keys, media, tokens, stores),
 * preceded by a best-effort DSK-signed self-removal with a short timeout so a stolen phone also
 * leaves the signed device list and its tokens die. The wipe never depends on the network.
 *
 * The DB is locked when the PIN is wrong, so the few fields the self-removal needs (user id,
 * device id, MIK public key, DSK alias — none of them secret) are remembered in SecureStore while
 * the app is unlocked ({@link rememberRemovalIdentity}) and erased by the wipe.
 */
import * as SecureStore from "expo-secure-store";

import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import type { OwnIdentity } from "@/lib/identity/own-identity-store";
import { activeNames } from "@/lib/servers/active-profile";

import { destructiveSignOut, type DestructiveSignOutDeps, type DestructiveSignOutResult } from "./destructive-sign-out";

export type RemovalIdentity = Pick<OwnIdentity, "userId" | "deviceId" | "mikPublic" | "dskAlias">;

export const SECURE_STORE_REMOVAL_IDENTITY_KEY = activeNames().secureKey("gdot.device.removal");
const OPTS: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
/** Self-removal + logout budget during an attempt-limit wipe (the phone may be offline). */
export const ATTEMPT_WIPE_NETWORK_TIMEOUT_MS = 5_000;

export async function rememberRemovalIdentity(own: RemovalIdentity | null): Promise<void> {
  if (!own) return;
  await SecureStore.setItemAsync(
    SECURE_STORE_REMOVAL_IDENTITY_KEY,
    JSON.stringify({ userId: own.userId, deviceId: own.deviceId, mikPublicB64: bytesToBase64(own.mikPublic), dskAlias: own.dskAlias }),
    OPTS,
  );
}

export async function loadRemovalIdentity(): Promise<RemovalIdentity | null> {
  const raw = await SecureStore.getItemAsync(SECURE_STORE_REMOVAL_IDENTITY_KEY, OPTS);
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as Record<string, unknown>;
    if ([p.userId, p.deviceId, p.mikPublicB64, p.dskAlias].some((x) => typeof x !== "string")) return null;
    return { userId: p.userId as string, deviceId: p.deviceId as string, mikPublic: base64ToBytes(p.mikPublicB64 as string), dskAlias: p.dskAlias as string };
  } catch {
    return null;
  }
}

export async function forgetRemovalIdentity(): Promise<void> {
  await SecureStore.deleteItemAsync(SECURE_STORE_REMOVAL_IDENTITY_KEY, OPTS);
}

/** The own identity from the open DB, else the copy remembered while unlocked. */
export async function resolveRemovalIdentity(d: {
  isDbOpen: () => boolean;
  ownIdentityStore: { get(): Promise<RemovalIdentity | null> };
}): Promise<RemovalIdentity | null> {
  let open = true; // unknown → try the DB (it fails fast when closed)
  try {
    open = d.isDbOpen();
  } catch {
    /* keep trying the DB */
  }
  if (open) {
    const own = await d.ownIdentityStore.get().catch(() => null);
    if (own) return own;
  }
  return loadRemovalIdentity().catch(() => null);
}

/**
 * The shared silent wipe (attempt limit, round 3; duress PIN, round 4 — identical on purpose): the destructive sign-out with a short network budget. Every local step
 * runs even when offline; the server-side removal is then left for the recovery code.
 */
export function wipeAfterFailedPins(deps: DestructiveSignOutDeps): Promise<DestructiveSignOutResult> {
  return destructiveSignOut({ ...deps, logoutTimeoutMs: deps.logoutTimeoutMs ?? ATTEMPT_WIPE_NETWORK_TIMEOUT_MS });
}
