/**
 * Step 11 (decision: only a REAL software fallback blocks): when the startup audit finds this
 * phone's keys in software storage although it has secure hardware ("SOFTWARE_FALLBACK"), the
 * phone must be set up again and may not send anything new — 1:1, group, media or reactions.
 * A phone that simply has no secure hardware (Expo Go, emulators: hwLevel SOFTWARE from the
 * start) is NOT blocked; its devices are labelled with their level in the signed list.
 */
import type { HardwareFailure, HardwareKeys } from "./hardware-keys";

export const SEND_BLOCKED_MESSAGE =
  "Sending is turned off on this phone: its keys are stored in software although it has secure hardware. Set this phone up again (link it from another device or use your recovery code).";

export class SendBlockedError extends Error {
  readonly code = "SOFTWARE_FALLBACK" as const;
  constructor() {
    super(SEND_BLOCKED_MESSAGE);
    this.name = "SendBlockedError";
  }
}

export type SendGuard = () => void;

export const isSendBlockingFailure = (f: Pick<HardwareFailure, "code">) => f.code === "SOFTWARE_FALLBACK";

/** Throws SendBlockedError once the hardware facade reported a software fallback. */
export function softwareFallbackGuard(source: Pick<HardwareKeys, "recentFailures">): SendGuard {
  return () => {
    if (source.recentFailures().some(isSendBlockingFailure)) throw new SendBlockedError();
  };
}

export function isSendBlocked(source: Pick<HardwareKeys, "recentFailures">): boolean {
  return source.recentFailures().some(isSendBlockingFailure);
}
