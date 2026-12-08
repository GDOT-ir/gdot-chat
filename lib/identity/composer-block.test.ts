/**
 * Phase 2 round 0: the composer's combined "may send?" answer for 1:1 and group rooms.
 */
import { describe, expect, it } from "vitest";

import { COMPOSER_BLOCK_MESSAGES, composerBlock } from "@/lib/identity/composer-block";
import { SEND_BLOCKED_MESSAGE } from "@/lib/identity/send-block";

describe("composerBlock", () => {
  it("is null when nothing blocks (no input, gate OK, no fallback, no or harmless peer state)", () => {
    expect(composerBlock({})).toBeNull();
    expect(composerBlock({ appGate: { kind: "OK" }, softwareFallback: false, peerBlocked: null })).toBeNull();
    // A missing list is fetched and verified by the send path; it does not grey out the composer.
    expect(composerBlock({ peerBlocked: "no_verified_list" })).toBeNull();
  });

  it("app gate first: upgrade required and missing KT key beat every other reason", () => {
    const minVersion = `${1 + Math.floor(Math.random() * 50)}.0.0`;
    expect(composerBlock({ appGate: { kind: "UPGRADE_REQUIRED", minVersion }, softwareFallback: true, peerBlocked: "mik_changed" })?.reason).toBe(
      "upgrade_required",
    );
    expect(composerBlock({ appGate: { kind: "KT_KEY_MISSING" }, softwareFallback: true })?.reason).toBe("kt_key_missing");
  });

  it("software fallback beats a peer block and uses the step 11 message", () => {
    const b = composerBlock({ softwareFallback: true, peerBlocked: "identity_changed" });
    expect(b).toEqual({ reason: "software_fallback", message: SEND_BLOCKED_MESSAGE });
  });

  it("peer blocks: MIK changed and re-keyed list each have their own message", () => {
    for (const r of ["mik_changed", "identity_changed"] as const) {
      expect(composerBlock({ peerBlocked: r })).toEqual({ reason: r, message: COMPOSER_BLOCK_MESSAGES[r] });
    }
    expect(new Set(Object.values(COMPOSER_BLOCK_MESSAGES)).size).toBe(Object.keys(COMPOSER_BLOCK_MESSAGES).length);
  });
});
