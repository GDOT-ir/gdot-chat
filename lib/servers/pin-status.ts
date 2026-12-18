/**
 * Round 4: blocking trust problems of the active profile, shown by ServerTrustGate.
 */
import { createStore } from "zustand/vanilla";

export type PinMismatch = { host: string; seenPins: string[]; at: number; reason: string };
export type TrustBlock =
  | { code: "PIN_MISMATCH"; mismatch: PinMismatch }
  | { code: "SERVER_CHANGED"; expected: string; got: string }
  | { code: "PIN_UNCONFIRMED" }
  | { code: "PINNING_UNAVAILABLE" }
  | { code: "HTTPS_REQUIRED" }
  | { code: "SYSTEM_TRUST_DEV_ONLY" };

export type PinStatusState = { block: TrustBlock | null };

export const pinStatus = createStore<PinStatusState>(() => ({ block: null }));

export function reportTrustBlock(block: TrustBlock): void {
  const cur = pinStatus.getState().block;
  // A server-changed block outranks a later pin failure; keep the first strong one.
  if (cur?.code === "SERVER_CHANGED" && block.code !== "SERVER_CHANGED") return;
  pinStatus.setState({ block });
}

export function clearTrustBlock(): void {
  pinStatus.setState({ block: null });
}
