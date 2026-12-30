/**
 * iOS NSFileProtectionComplete security:check guard:
 * - Verifies GdotHardwareKeysAppDelegateSubscriber.swift explicitly applies
 *   FileProtectionType.complete to Documents, Application Support, and Caches at launch
 *   and when protected data becomes available.
 * - Verifies GdotBackgroundSyncCoordinator.swift handles locked-state failures gracefully
 *   (preserves deferred expired files for unlock catch-up) and catches up on unlock.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../..");

describe("iOS NSFileProtectionComplete guard", () => {
  it("explicitly applies FileProtectionType.complete to Documents, Application Support, and Caches", () => {
    const src = readFileSync(
      path.join(
        REPO_ROOT,
        "modules/gdot-hardware-keys/ios/GdotHardwareKeysAppDelegateSubscriber.swift",
      ),
      "utf8",
    );
    expect(src).toContain("FileProtectionType.complete");
    expect(src).toContain(".documentDirectory");
    expect(src).toContain(".applicationSupportDirectory");
    expect(src).toContain(".cachesDirectory");
    expect(src).toContain("applyCompleteFileProtection()");
    expect(src).toContain("applicationProtectedDataDidBecomeAvailable");
  });

  it("handles locked-state background expiry reaping gracefully and catches up on unlock", () => {
    const coordinator = readFileSync(
      path.join(
        REPO_ROOT,
        "modules/gdot-background-sync/ios/GdotBackgroundSyncCoordinator.swift",
      ),
      "utf8",
    );
    expect(coordinator).toContain("deferredDueToLock");
    expect(coordinator).toContain("fm.fileExists(atPath: targetUrl.path)");

    const bgSub = readFileSync(
      path.join(
        REPO_ROOT,
        "modules/gdot-background-sync/ios/GdotBackgroundSyncAppDelegateSubscriber.swift",
      ),
      "utf8",
    );
    expect(bgSub).toContain("applicationProtectedDataDidBecomeAvailable");
    expect(bgSub).toContain("runExpiryReaperNow()");

    const maintenance = readFileSync(
      path.join(REPO_ROOT, "lib/services/wiring/maintenance.ts"),
      "utf8",
    );
    expect(maintenance).toContain("catchUpExpiryReaperOnUnlock");
  });
});
