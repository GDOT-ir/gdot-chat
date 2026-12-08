/**
 * Phase 2 round 0: one answer to "may the composer send right now?" for 1:1 and group rooms.
 * The send path still enforces every rule (SyncService sendGuard, peer directory); this only lets
 * the UI grey out and disable the send / record controls instead of letting a tap fail.
 *
 * Order (first match wins):
 *  1. app gate (426 "update required" / release build without a KT key) — the whole app is blocked;
 *  2. this phone's keys fell back to software storage (SOFTWARE_FALLBACK);
 *  3. 1:1 only: the contact's identity changed (new MIK, or their device list was re-keyed) and
 *     must be accepted first. Group rooms never pass a peer block: a member whose identity changed
 *     is skipped by the sender-key fan-out, the rest of the group still gets the message.
 */
import type { AppGateState } from "@/lib/app-gate/app-gate";

import type { BlockReason } from "./peer-directory";
import { SEND_BLOCKED_MESSAGE } from "./send-block";

export type ComposerBlockReason = "upgrade_required" | "kt_key_missing" | "software_fallback" | "mik_changed" | "identity_changed";

export type ComposerBlock = { reason: ComposerBlockReason; message: string } | null;

export const COMPOSER_BLOCK_MESSAGES: Record<ComposerBlockReason, string> = {
  upgrade_required: "Sending is turned off: this version of the app is no longer supported. Install the latest version.",
  kt_key_missing: "Sending is turned off: this build has no key-transparency key.",
  software_fallback: SEND_BLOCKED_MESSAGE,
  mik_changed: "Can't send: this contact's identity changed. Check their safety number first.",
  identity_changed: "Can't send: this contact's devices were re-keyed. Check their safety number first.",
};

export function composerBlock(input: {
  appGate?: AppGateState | null;
  softwareFallback?: boolean;
  /** 1:1 rooms only. `no_verified_list` does not block (the send path fetches and verifies the list). */
  peerBlocked?: BlockReason | null;
}): ComposerBlock {
  const make = (reason: ComposerBlockReason): ComposerBlock => ({ reason, message: COMPOSER_BLOCK_MESSAGES[reason] });
  if (input.appGate?.kind === "UPGRADE_REQUIRED") return make("upgrade_required");
  if (input.appGate?.kind === "KT_KEY_MISSING") return make("kt_key_missing");
  if (input.softwareFallback) return make("software_fallback");
  if (input.peerBlocked === "mik_changed" || input.peerBlocked === "identity_changed") return make(input.peerBlocked);
  return null;
}
