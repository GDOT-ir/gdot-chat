/**
 * GC-17 startup/unlock self-check: a registered phone (local_identity row present) must also have
 * a readable identity private key. Without it nothing can be encrypted, sealed or replenished — the
 * key is random and cannot be recovered, so the only fix is to set the phone up again.
 */
import type { ICryptoKeyStore } from "@/lib/db/crypto-key-store";
import type { IIdentityStore } from "@/lib/db/identity-store";

import { IdentityKeyUnavailableError } from "./identity-key-protector";

export type LocalIdentityHealth =
  /** Registered and the identity key reads back. */
  | "ok"
  /** No local identity yet (signed out / registration not finished): nothing to check. */
  | "not-registered"
  /** The identity row exists but its private key column is empty (GC-17). */
  | "key-missing"
  /** The stored key exists but cannot be unwrapped on this phone. */
  | "key-unreadable";

export function needsSetUpAgain(health: LocalIdentityHealth): boolean {
  return health === "key-missing" || health === "key-unreadable";
}

/**
 * Other errors (DB locked while checking, I/O) are rethrown: they say nothing about the key, and the
 * caller decides (a quiet DB cancel aborts the start).
 */
export async function checkLocalIdentityHealth(deps: {
  identityStore: Pick<IIdentityStore, "getLocalIdentity">;
  cryptoKeyStore: Pick<ICryptoKeyStore, "getIdentityPrivateKey">;
}): Promise<LocalIdentityHealth> {
  const local = await deps.identityStore.getLocalIdentity();
  if (!local) return "not-registered";
  let key: Uint8Array | null;
  try {
    key = await deps.cryptoKeyStore.getIdentityPrivateKey();
  } catch (e) {
    if (e instanceof IdentityKeyUnavailableError) return "key-unreadable";
    throw e;
  }
  if (!key || key.length === 0) return "key-missing";
  key.fill(0);
  return "ok";
}
