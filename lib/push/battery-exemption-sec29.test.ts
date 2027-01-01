/**
 * SEC-29: "Allow unrestricted battery" must never silently no-op.
 * - intranet flavor declares REQUEST_IGNORE_BATTERY_OPTIMIZATIONS -> direct one-tap prompt first.
 * - play flavor does not declare it -> opens Android's standard battery-optimization settings,
 *   falling back to App info and then generic Settings.
 * Source-level checks complement the JVM unit tests in
 * modules/gdot-background-sync/android/src/test/.../BatterySettingsTargetsTest.kt.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { requireGeneratedPathOrSkipLocally } from "@/lib/test/ci-env-guard";

import type { GdotBackgroundSyncNative } from "../../modules/gdot-background-sync/src/types";
import { PushFallbackController, type PushApiClient } from "@/lib/push/push-transport";

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const MODULE_DIR = "modules/gdot-background-sync/android/src/main/java/expo/modules/gdotbackgroundsync";
const BATTERY = "android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS";

describe("SEC-29 native battery settings fallback", () => {
  const targets = read(MODULE_DIR + "/BatterySettingsTargets.kt");
  const module = read(MODULE_DIR + "/GdotBackgroundSyncModule.kt");

  it("intranet path: direct prompt is first only when the permission is declared", () => {
    expect(targets).toMatch(
      /return if \(declaresDirectRequestPermission\) \{\s*listOf\(BatterySettingsTarget\.DIRECT_REQUEST\) \+ fallback/,
    );
  });

  it("play path: fallback order is battery-optimization settings, then App info, then generic Settings", () => {
    const fallback = targets.match(/val fallback = listOf\(([\s\S]*?)\)/);
    expect(fallback).not.toBeNull();
    const order = [...fallback![1].matchAll(/BatterySettingsTarget\.(\w+)/g)].map((m) => m[1]);
    expect(order).toEqual(["BATTERY_OPTIMIZATION_SETTINGS", "APP_DETAILS_SETTINGS", "SYSTEM_SETTINGS"]);
    expect(targets).toMatch(/\} else \{\s*fallback\s*\}/);
  });

  it("maps each target to a permission-free Settings action (except the direct prompt)", () => {
    expect(module).toContain("Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS");
    expect(module).toContain("Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)");
    expect(module).toContain("Settings.ACTION_APPLICATION_DETAILS_SETTINGS");
    expect(module).toContain("Settings.ACTION_SETTINGS");
  });

  it("checks the merged manifest for the permission and tries each planned target until one launches", () => {
    expect(module).toContain("PackageManager.GET_PERMISSIONS");
    expect(module).toContain("BatterySettingsTargets.declaresDirectRequestPermission(info.requestedPermissions)");
    expect(module).toContain("BatterySettingsTargets.plan(Build.VERSION.SDK_INT, declaresDirectBatteryRequestPermission(ctx))");
    expect(module).toMatch(/for \(target in plan\) \{\s*try \{\s*ctx\.startActivity\(batterySettingsIntent\(ctx, target\)\)/);
  });

  const ANDROID_APP = path.join(ROOT, "android/app");
  it.skipIf(!requireGeneratedPathOrSkipLocally(ANDROID_APP, "generated android/ project"))("generated manifests: intranet declares the permission, main (play) does not", () => {
    expect(read("android/app/src/main/AndroidManifest.xml")).not.toContain(BATTERY);
    expect(read("android/app/src/intranet/AndroidManifest.xml")).toContain(BATTERY);
  });
});

describe("SEC-29 push controller battery exemption wiring", () => {
  function makeController(native: Partial<GdotBackgroundSyncNative> | null) {
    const api: PushApiClient = {
      setPushToken: vi.fn(async () => undefined),
      probePush: vi.fn(async () => ({ fcmConfigured: false, fcmReachable: false, reason: "fcm_not_configured", probeId: null })),
    };
    return new PushFallbackController({
      api,
      getHubUrl: () => "https://chat.example.org/hubs/messages",
      getAccessToken: async () => "jwt-token",
      clientVersion: "0.0.0-test",
      nativeModule: native as GdotBackgroundSyncNative | null,
      storage: { getItem: async () => null, setItem: async () => undefined },
    });
  }

  it("delegates the button press to the native module (which picks direct prompt vs settings)", async () => {
    const request = vi.fn(async () => true);
    const ctrl = makeController({
      isSupported: () => true,
      isIgnoringBatteryOptimizations: () => false,
      requestIgnoreBatteryOptimizations: request,
    });
    await expect(ctrl.requestBatteryExemption()).resolves.toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("reports false (not a crash) when the native side could not open any settings screen", async () => {
    const ctrl = makeController({
      isSupported: () => true,
      isIgnoringBatteryOptimizations: () => false,
      requestIgnoreBatteryOptimizations: vi.fn(async () => false),
    });
    await expect(ctrl.requestBatteryExemption()).resolves.toBe(false);
  });

  it("returns false when background sync is unsupported or the native module is missing", async () => {
    const request = vi.fn(async () => true);
    const unsupported = makeController({
      isSupported: () => false,
      isIgnoringBatteryOptimizations: () => false,
      requestIgnoreBatteryOptimizations: request,
    });
    await expect(unsupported.requestBatteryExemption()).resolves.toBe(false);
    expect(request).not.toHaveBeenCalled();
    await expect(makeController(null).requestBatteryExemption()).resolves.toBe(false);
  });

  it("refreshes batteryExempt from the OS after returning from settings", async () => {
    let exempt = false;
    const ctrl = makeController({
      isSupported: () => true,
      isIgnoringBatteryOptimizations: () => exempt,
      requestIgnoreBatteryOptimizations: vi.fn(async () => {
        exempt = true;
        return true;
      }),
    });
    expect(ctrl.getState().batteryExempt).toBe(false);
    await ctrl.requestBatteryExemption();
    expect(ctrl.getState().batteryExempt).toBe(true);
  });
});
