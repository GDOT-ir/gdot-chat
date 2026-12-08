/**
 * In-memory state of a registration in progress (never persisted): the chosen username and the
 * recovery entropy whose 24 words the user is writing down / has confirmed. Kept until the account
 * exists so a "username taken" error does not force a new recovery code.
 */
import { zeroize } from "@/lib/identity/bytes";

export type PendingRegistration = {
  username: string;
  deviceName: string;
  recoveryEntropy: Uint8Array;
  /** True once the user confirmed the words on the recovery-code screen. */
  codeConfirmed: boolean;
};

let current: PendingRegistration | null = null;

export function setPendingRegistration(p: PendingRegistration): void {
  if (current && current.recoveryEntropy !== p.recoveryEntropy) zeroize(current.recoveryEntropy);
  current = p;
}

export function peekPendingRegistration(): PendingRegistration | null {
  return current;
}

export function updatePendingRegistration(change: Partial<Omit<PendingRegistration, "recoveryEntropy">>): void {
  if (current) current = { ...current, ...change };
}

/** The account exists (or the user gave up): forget the entropy. */
export function clearPendingRegistration(): void {
  if (current) zeroize(current.recoveryEntropy);
  current = null;
}
