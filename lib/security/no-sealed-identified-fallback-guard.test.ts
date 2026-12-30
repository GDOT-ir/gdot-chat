/**
 * SEC-91 / SEC-92 / SEC-94 security:check guard:
 * Prevents ANY silent sealed -> identified fallback (messagesApi.send / groupsApi.send /
 * attachmentsApi.create / putChunk / complete) after a sealed attempt in known send modules.
 *
 * The frozen allowlist contains ZERO finding-based exceptions — only explicit
 * user-chosen-identified branches where sealed sender is explicitly unconfigured/disabled.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../..");

export const STRICT_SEALED_ONLY_MODULES = Object.freeze([
  "lib/session/sealed-sender/sealed-control-transport.ts",
  "lib/profile/profile-photo-transport.ts",
  "lib/profile/profile-photo-service.ts",
  "lib/status/pir-status-distribution.ts",
  "lib/services/app-services.ts",
]);

export const KNOWN_SEND_MODULES = Object.freeze([
  "lib/session/sync/outgoing-sender.ts",
  "lib/session/sync/sealed-delivery-queue.ts",
  "lib/session/group-sender-keys/messaging.ts",
  "lib/session/sealed-sender-service.ts",
  "lib/session/sealed-sender/group-send.ts",
  "lib/media/transfer/chunks-and-crypto.ts",
  "lib/session/sealed-sender/control-send.ts",
  "lib/services/wiring/crypto-identity.ts",
]);

/** Frozen allowlist: ONLY explicit user-chosen-identified branches (no finding-based entries). */
export const ALLOWED_IDENTIFIED_SITES = Object.freeze({
  "lib/session/sync/sealed-delivery-queue.ts::user-consented-first-contact":
    "Explicit user-approved identified first message (SEC-95) gated by allowConsentedFirstContact === true; never used by SEC-93 control sends.",
  "lib/session/sync/sealed-delivery-queue.ts::user-opted-in-identified-chat":
    "Explicit per-conversation user opt-in (FEAT-46 Option A) gated by allowIdentifiedDelivery === true and reason === 'unsupported'; never used by SEC-93 control sends, groups, or media.",
  "lib/session/sync/sealed-delivery-queue.ts::user-chosen-identified":
    "User/server explicitly disabled or unconfigured sealed sender (!sealed?.isConfigured()).",
  "lib/session/group-sender-keys/messaging.ts::user-chosen-identified":
    "User/server explicitly disabled or unconfigured sealed sender (!sealedSender?.isConfigured()).",
  "lib/media/transfer/chunks-and-crypto.ts::user-chosen-identified":
    "User/server explicitly disabled or unconfigured sealed sender (!(sealedApi && ctx.isSealedSenderEnabled())).",
  "lib/session/sealed-sender/control-send.ts::user-chosen-identified":
    "User/server explicitly disabled or unconfigured sealed sender (!sealed?.isConfigured()).",
});

const IDENTIFIED_CALL_RE = /\b(?:messagesApi\.send|groupsApi\.send|attachmentsApi\.(?:create|putChunk|complete))\s*\(/;
const SEALED_ATTEMPT_RE = /\b(?:trySendSealedMessage|trySendSealedGroupMessage|sendSealedMessageOrThrow|sendSealedGroupMessageStrict|issueAttachmentUploadToken|createAnonymousAttachment|putAnonymousAttachmentChunk|completeAnonymousAttachment)\s*\(/;
const ALLOW_MARKER_RE = /\/\/\s*sealed-fallback-allow:\s*([a-z0-9-]+)/;

export type FallbackViolation = {
  file: string;
  line: number;
  snippet: string;
  reason: string;
};

export function scanStrictSealedOnlyModule(file: string, source: string): FallbackViolation[] {
  const lines = source.split("\n");
  const violations: FallbackViolation[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (IDENTIFIED_CALL_RE.test(line)) {
      violations.push({
        file,
        line: i + 1,
        snippet: line.trim(),
        reason: "Identified send/upload is forbidden in strict sealed-only modules.",
      });
    }
  }
  return violations;
}

export function scanForSilentSealedFallbacks(
  file: string,
  source: string,
  allowlist: Readonly<Record<string, string>> = ALLOWED_IDENTIFIED_SITES,
): FallbackViolation[] {
  const lines = source.split("\n");
  const violations: FallbackViolation[] = [];
  let sawSealedAttempt = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (SEALED_ATTEMPT_RE.test(line)) sawSealedAttempt = true;
    if (!IDENTIFIED_CALL_RE.test(line)) continue;

    const prev = i > 0 ? lines[i - 1] : "";
    const markerMatch = line.match(ALLOW_MARKER_RE) ?? prev.match(ALLOW_MARKER_RE);
    if (markerMatch) {
      const key = `${file}::${markerMatch[1]}`;
      if (key in allowlist) continue;
      violations.push({
        file,
        line: i + 1,
        snippet: line.trim(),
        reason: `Unknown sealed-fallback-allow marker '${markerMatch[1]}' (not in frozen allowlist).`,
      });
      continue;
    }

    if (sawSealedAttempt) {
      violations.push({
        file,
        line: i + 1,
        snippet: line.trim(),
        reason: "Identified send/upload appears after a sealed attempt without an explicit allowlisted marker.",
      });
    }
  }
  return violations;
}

describe("SEC-91/92/94 no silent sealed -> identified fallback guard", () => {
  it("contains only user-chosen-identified entries in the frozen allowlist", () => {
    for (const key of Object.keys(ALLOWED_IDENTIFIED_SITES)) {
      expect(key.endsWith("::user-chosen-identified") || key.endsWith("::user-consented-first-contact") || key.endsWith("::user-opted-in-identified-chat")).toBe(true);
    }
  });

  it("forbids any identified send in strict sealed-only profile, status, and app-services wiring modules", () => {
    const violations: FallbackViolation[] = [];
    for (const rel of STRICT_SEALED_ONLY_MODULES) {
      const src = readFileSync(path.join(REPO_ROOT, rel), "utf8");
      violations.push(...scanStrictSealedOnlyModule(rel, src));
    }
    expect(violations).toEqual([]);
    const badDirect = "await core.messagesApi.send(payload);";
    expect(scanStrictSealedOnlyModule("lib/services/app-services.ts", badDirect)).toHaveLength(1);
  });

  it("finds zero undeclared fallbacks across all known send and media upload modules", () => {
    const allViolations: FallbackViolation[] = [];
    for (const rel of KNOWN_SEND_MODULES) {
      const src = readFileSync(path.join(REPO_ROOT, rel), "utf8");
      allViolations.push(...scanForSilentSealedFallbacks(rel, src));
    }
    expect(allViolations).toEqual([]);
  });

  it("rejects undeclared null-coalescing, catch fallbacks, and anonymous upload fallbacks", () => {
    const badCoalesce = `
      const sealedRes = await sealed?.trySendSealedMessage(p);
      const result = sealedRes ?? await this.host.messagesApi.send(p);
    `;
    expect(scanForSilentSealedFallbacks("lib/session/sync/outgoing-sender.ts", badCoalesce)).toHaveLength(1);

    const badCatch = `
      try { return await sealed.sendSealedMessageOrThrow(p); }
      catch { return await messagesApi.send(p); }
    `;
    expect(scanForSilentSealedFallbacks("lib/session/sync/outgoing-sender.ts", badCatch)).toHaveLength(1);

    const badUpload = `
      try { await sealedApi.createAnonymousAttachment(tok, req); }
      catch { return ctx.attachmentsApi.create(req); }
    `;
    expect(scanForSilentSealedFallbacks("lib/media/transfer/chunks-and-crypto.ts", badUpload)).toHaveLength(1);

    const badGroup = `
      const r = await sealedSender.trySendSealedGroupMessage(p);
      if (!r) return groupsApi.send(gid, body);
    `;
    expect(scanForSilentSealedFallbacks("lib/session/group-sender-keys/messaging.ts", badGroup)).toHaveLength(1);
  });

  it("allows only explicitly declared user-chosen-identified branches", () => {
    const ok = `
      if (sealed?.isConfigured()) return sealed.sendSealedMessageOrThrow(p);
      // sealed-fallback-allow: user-chosen-identified
      return messagesApi.send(p);
    `;
    expect(scanForSilentSealedFallbacks("lib/session/sync/sealed-delivery-queue.ts", ok)).toEqual([]);
  });

  it("SEC-95 user-consented-first-contact cannot fire without allowConsentedFirstContact === true and never from control-send", () => {
    const queueSrc = readFileSync(path.join(REPO_ROOT, "lib/session/sync/sealed-delivery-queue.ts"), "utf8");
    expect(queueSrc).toContain("allowConsentedFirstContact === true");
    expect(queueSrc).toContain("// sealed-fallback-allow: user-consented-first-contact");
    const controlSrc = readFileSync(path.join(REPO_ROOT, "lib/session/sealed-sender/control-send.ts"), "utf8");
    expect(controlSrc).not.toContain("allowConsentedFirstContact");
    expect(controlSrc).not.toContain("user-consented-first-contact");
  });
});
