/**
 * In-memory hand-off between the registration flow and the recovery-code screens (never
 * persisted). Step 7 sets `pendingSetup` before routing to /(auth)/recovery-code and reads
 * `takeRestoredRecoveryCode()` after /(auth)/enter-recovery-code.
 */
import { zeroize } from "./bytes";

export type PendingRecoverySetup = {
  entropy: Uint8Array;
  /** Optional Shamir share texts to show next to the words. */
  shareTexts?: string[];
  /** Where to go once the user confirmed the words. */
  next: string;
};

export type RestoredRecoveryCode = { entropy: Uint8Array; passphrase: string };

let pendingSetup: PendingRecoverySetup | null = null;
let restored: RestoredRecoveryCode | null = null;

export function setPendingRecoverySetup(p: PendingRecoverySetup): void {
  if (pendingSetup && pendingSetup.entropy !== p.entropy) zeroize(pendingSetup.entropy);
  pendingSetup = p;
}
export function peekPendingRecoverySetup(): PendingRecoverySetup | null {
  return pendingSetup;
}
/** Ends the setup: the caller has already derived what it needs from the entropy. */
export function clearPendingRecoverySetup(): void {
  if (pendingSetup) zeroize(pendingSetup.entropy);
  pendingSetup = null;
}

export function setRestoredRecoveryCode(r: RestoredRecoveryCode): void {
  if (restored && restored.entropy !== r.entropy) zeroize(restored.entropy);
  restored = r;
}
export function takeRestoredRecoveryCode(): RestoredRecoveryCode | null {
  const r = restored;
  restored = null;
  return r;
}
