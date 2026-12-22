/** D-01: iOS vs Android parity tests for TLS pinning restartApp() & native module wiring. */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GdotTlsPinningNative } from "gdot-tls-pinning";

import { nativeRestartApp, setNativePinningForTests } from "./tls-pinning";

function makeFakeNative(restartApp: () => boolean | void): GdotTlsPinningNative {
  return {
    setPins: vi.fn(),
    clearPins: vi.fn(),
    pinnedHostCount: vi.fn(() => 0),
    lastFailure: vi.fn(() => null),
    probe: vi.fn(async () => JSON.stringify({ chain: [] })),
    restartApp,
    platformStatus: vi.fn(() => "unverified"),
  };
}

afterEach(() => {
  setNativePinningForTests(null);
});

describe("D-01 nativeRestartApp iOS/Android compatibility", () => {
  it("returns false when native module is unavailable", () => {
    setNativePinningForTests(null);
    expect(nativeRestartApp()).toBe(false);
  });

  it("returns true when Android void restartApp() returns undefined", () => {
    const fn = vi.fn(() => undefined);
    setNativePinningForTests(makeFakeNative(fn));
    expect(nativeRestartApp()).toBe(true);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("preserves boolean return value from iOS restartApp()", () => {
    setNativePinningForTests(makeFakeNative(() => true));
    expect(nativeRestartApp()).toBe(true);

    setNativePinningForTests(makeFakeNative(() => false));
    expect(nativeRestartApp()).toBe(false);
  });
});

describe("D-01 static iOS parity configuration contracts", () => {
  const root = path.resolve(__dirname, "../..");

  it("registers AppDelegateSubscribers for TLS pinning, background sync, and backup exclusion", () => {
    const tlsCfg = JSON.parse(fs.readFileSync(path.join(root, "modules/gdot-tls-pinning/expo-module.config.json"), "utf8"));
    const bgCfg = JSON.parse(fs.readFileSync(path.join(root, "modules/gdot-background-sync/expo-module.config.json"), "utf8"));
    const hwkCfg = JSON.parse(fs.readFileSync(path.join(root, "modules/gdot-hardware-keys/expo-module.config.json"), "utf8"));

    expect(tlsCfg.apple.appDelegateSubscribers).toContain("GdotTlsPinningAppDelegateSubscriber");
    expect(bgCfg.apple.appDelegateSubscribers).toContain("GdotBackgroundSyncAppDelegateSubscriber");
    expect(hwkCfg.apple.appDelegateSubscribers).toContain("GdotHardwareKeysAppDelegateSubscriber");
  });

  it("sets kSecAttrSynchronizable: false on iOS biometric secret and background wake credentials", () => {
    const hwk = fs.readFileSync(path.join(root, "modules/gdot-hardware-keys/ios/HardwareKeyStore.swift"), "utf8");
    const bg = fs.readFileSync(path.join(root, "modules/gdot-background-sync/ios/GdotBackgroundSyncCoordinator.swift"), "utf8");

    expect(hwk).toContain("kSecAttrSynchronizable as String: false");
    expect(bg).toContain("kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly");
    expect(bg).toContain("kSecAttrSynchronizable as String: false");
  });

  it("implements all 13 libsignal native methods in GdotLibSignalModule.swift", () => {
    const swift = fs.readFileSync(path.join(root, "modules/gdot-libsignal/ios/GdotLibSignalModule.swift"), "utf8");
    const required = [
      "processPreKeyBundle",
      "signalEncrypt",
      "signalDecrypt",
      "signalDecryptPreKey",
      "createSenderKeyDistributionMessage",
      "processSenderKeyDistributionMessage",
      "groupEncrypt",
      "groupDecrypt",
      "validateSenderCertificate",
      "sealedSenderEncryptMessage",
      "sealedSenderEncrypt",
      "sealedSenderMultiRecipientEncrypt",
      "sealedSenderDecryptMessage",
    ];
    for (const method of required) {
      expect(swift).toContain(`AsyncFunction("${method}")`);
    }
  });
});
