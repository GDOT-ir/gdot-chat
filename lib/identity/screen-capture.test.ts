/** Phase 2 round 5 — the shared FLAG_SECURE owner: any wanting party keeps it on; no needless native calls. */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { ScreenCapture } from "./screen-capture";

function rig() {
  const calls: boolean[] = [];
  const sc = new ScreenCapture(async (b) => void calls.push(b));
  return { sc, calls };
}

describe("ScreenCapture", () => {
  it("is on when any of recovery screen, setting or switcher cover wants it", async () => {
    const { sc, calls } = rig();
    await sc.set({ setting: true });
    await sc.set({ forced: true });
    await sc.set({ setting: false });
    expect(sc.blocked).toBe(true); // the recovery screen still needs it
    await sc.set({ switcherCover: true });
    await sc.set({ forced: false });
    expect(sc.blocked).toBe(true);
    await sc.set({ switcherCover: false });
    expect(sc.blocked).toBe(false);
    expect(calls).toEqual([true, false]); // only changes reach the native call
  });

  it("closing a recovery screen does not clear the screenshot setting", async () => {
    const { sc, calls } = rig();
    await sc.set({ setting: true });
    await sc.set({ forced: true });
    await sc.set({ forced: false });
    expect(sc.blocked).toBe(true);
    expect(calls).toEqual([true]);
  });

  it("a failing native call is retried on the next change", async () => {
    let fail = true;
    const calls: boolean[] = [];
    const sc = new ScreenCapture(async (b) => {
      calls.push(b);
      if (fail) throw new Error("no activity");
    });
    await sc.set({ setting: true });
    fail = false;
    await sc.set({ setting: true });
    expect(calls).toEqual([true, true]);
  });
});


/** Extracts the JSDoc comment immediately preceding `setScreenCaptureBlocked` in types.ts. */
export function extractSetScreenCaptureBlockedDoc(typesSource: string): string | null {
  const m = typesSource.match(/(\/\*\*[\s\S]*?\*\/)\s*setScreenCaptureBlocked\s*\(/);
  return m ? m[1]! : null;
}

/** Checks that the TS bridge JSDoc matches the iOS ScreenCaptureProtector implementation. */
export function auditScreenCaptureDocParity(typesSource: string, iosSwiftSource: string): string[] {
  const issues: string[] = [];
  const doc = extractSetScreenCaptureBlockedDoc(typesSource);
  if (!doc) return ["Missing JSDoc comment above setScreenCaptureBlocked in types.ts"];
  const hasIosImpl =
    /class\s+ScreenCaptureProtector\b/.test(iosSwiftSource) &&
    /captureProtector\.setBlocked\s*\(/.test(iosSwiftSource);
  if (hasIosImpl) {
    if (/\bno[-\s]?op\b|not implemented|does nothing/i.test(doc)) {
      issues.push("JSDoc claims iOS is a no-op/unimplemented even though ScreenCaptureProtector is implemented in Swift");
    }
    for (const token of ["FLAG_SECURE", "ScreenCaptureProtector", "isCaptured", "onScreenshotTaken"]) {
      if (!doc.includes(token)) {
        issues.push("JSDoc is missing expected platform detail: " + token);
      }
    }
  }
  return issues;
}

describe("FEAT-30: setScreenCaptureBlocked JSDoc matches native implementations", () => {
  const root = path.resolve(__dirname, "../..");

  it("types.ts JSDoc accurately describes Android FLAG_SECURE and iOS ScreenCaptureProtector", () => {
    const typesSrc = readFileSync(path.join(root, "modules/gdot-hardware-keys/src/types.ts"), "utf8");
    const iosSrc = readFileSync(
      path.join(root, "modules/gdot-hardware-keys/ios/GdotHardwareKeysModule.swift"),
      "utf8",
    );
    const androidSrc = readFileSync(
      path.join(
        root,
        "modules/gdot-hardware-keys/android/src/main/java/expo/modules/gdothardwarekeys/GdotHardwareKeysModule.kt",
      ),
      "utf8",
    );
    expect(androidSrc).toContain("FLAG_SECURE");
    expect(auditScreenCaptureDocParity(typesSrc, iosSrc)).toEqual([]);
  });

  it("guard catches stale 'iOS: no-op' doc when ScreenCaptureProtector exists", () => {
    const staleTypes = "/** Android: toggles FLAG_SECURE. iOS: no-op. */\nsetScreenCaptureBlocked(blocked: boolean): Promise<void>;";
    const swiftImpl = "private final class ScreenCaptureProtector {}\nself.captureProtector.setBlocked(blocked)";
    const issues = auditScreenCaptureDocParity(staleTypes, swiftImpl);
    expect(issues.join("\n")).toContain("no-op");
  });
});
