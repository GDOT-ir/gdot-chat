/**
 * In-memory handoff when registration / sign-in needs an app PIN before the KEK can be created
 * or unlocked. Never holds a password (there is none since Phase 1 step 7); a pending
 * registration holds the recovery entropy, which is zeroised when the handoff is dropped.
 */
import { zeroize } from "@/lib/identity/bytes";

export type PendingAppPinAuth =
  | {
      kind: "register";
      username: string;
      deviceName: string;
      /** Entropy behind the recovery code the user already confirmed. */
      recoveryEntropy: Uint8Array;
    }
  | {
      /** Step 10: recover the account on this (new) phone with the recovery code. */
      kind: "recover";
      deviceName: string;
      recoveryEntropy: Uint8Array;
      passphrase: string;
    }
  | {
      /** "Sign in on this phone": unlock the existing account with the app PIN. */
      kind: "signin";
    };

const holdsEntropy = (p: PendingAppPinAuth | null): p is Extract<PendingAppPinAuth, { recoveryEntropy: Uint8Array }> =>
  !!p && (p.kind === "register" || p.kind === "recover");

let pending: PendingAppPinAuth | null = null;

export function setPendingAppPinAuth(value: PendingAppPinAuth): void {
  if (pending && pending !== value && holdsEntropy(pending)) {
    if (!holdsEntropy(value) || value.recoveryEntropy !== pending.recoveryEntropy) zeroize(pending.recoveryEntropy);
  }
  pending = value;
}

export function takePendingAppPinAuth(): PendingAppPinAuth | null {
  const value = pending;
  pending = null;
  return value;
}

export function peekPendingAppPinAuth(): PendingAppPinAuth | null {
  return pending;
}

/** Drop any half-finished register / sign-in handoff (zeroises recovery entropy). */
export function clearPendingAppPinAuth(): void {
  if (holdsEntropy(pending)) zeroize(pending.recoveryEntropy);
  pending = null;
}
