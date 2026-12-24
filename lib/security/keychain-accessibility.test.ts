import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  auditKeychainAccessibility,
  collectKeychainSourceFiles,
  type VirtualSourceFile,
} from "./keychain-accessibility";
import { KEYCHAIN_ACCESSIBILITY_ALLOWLIST } from "./keychain-accessibility.allowlist";

const repoRoot = path.resolve(__dirname, "../..");

describe("SEC-34 regression guard: SecureStore keychainAccessible", () => {
  it("real repository has no unexpected violations and no stale allow-list entries", () => {
    const files = collectKeychainSourceFiles(repoRoot);
    const result = auditKeychainAccessibility(files, KEYCHAIN_ACCESSIBILITY_ALLOWLIST);
    expect(
      result.unexpectedViolations.map((v) => v.id + " (line " + v.line + "): " + v.reason),
    ).toEqual([]);
    expect(result.staleAllowlistIds).toEqual([]);
  });

  it("allows direct, local-constant, and cross-file-constant *_THIS_DEVICE_ONLY options", () => {
    const fixtures: VirtualSourceFile[] = [
      {
        file: "lib/opts.ts",
        content: [
          'import * as SecureStore from "expo-secure-store";',
          "export const SHARED_OPTS: SecureStore.SecureStoreOptions = {",
          "  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,",
          "};",
        ].join("\n"),
      },
      {
        file: "lib/good.ts",
        content: [
          'import * as SecureStore from "expo-secure-store";',
          'import { setItemAsync as writeSecure, WHEN_PASSCODE_SET_THIS_DEVICE_ONLY } from "expo-secure-store";',
          'import { SHARED_OPTS } from "@/lib/opts";',
          "const LOCAL_OPTS = { keychainAccessible: WHEN_PASSCODE_SET_THIS_DEVICE_ONLY } as SecureStore.SecureStoreOptions;",
          "export async function saveAll() {",
          '  await SecureStore.setItemAsync("a", "1", { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY });',
          '  await SecureStore.setItemAsync("b", "2", LOCAL_OPTS);',
          '  await SecureStore.setItemAsync("c", "3", SHARED_OPTS);',
          '  await writeSecure("d", "4", { keychainAccessible: WHEN_PASSCODE_SET_THIS_DEVICE_ONLY });',
          "}",
        ].join("\n"),
      },
    ];
    const result = auditKeychainAccessibility(fixtures, {});
    expect(result.findings).toHaveLength(4);
    expect(result.violations).toEqual([]);
    expect(result.unexpectedViolations).toEqual([]);
  });

  it("flags missing options, missing property, and weaker accessibility constants", () => {
    const fixtures: VirtualSourceFile[] = [
      {
        file: "lib/bad.ts",
        content: [
          'import * as SecureStore from "expo-secure-store";',
          "export async function writeWeak() {",
          '  await SecureStore.setItemAsync("k1", "v");',
          '  await SecureStore.setItemAsync("k2", "v", { requireAuthentication: true });',
          '  await SecureStore.setItemAsync("k3", "v", { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK });',
          '  await SecureStore.setItemAsync("k4", "v", { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY });',
          '  await SecureStore.setItemAsync("k5", "v", { keychainAccessible: SecureStore.ALWAYS });',
          "}",
        ].join("\n"),
      },
    ];
    const result = auditKeychainAccessibility(fixtures, {});
    expect(result.unexpectedViolations).toHaveLength(5);
    expect(result.unexpectedViolations.map((v) => v.keyExpr)).toEqual(['"k1"', '"k2"', '"k3"', '"k4"', '"k5"']);
  });

  it("flags stale allow-list entries when a violation is fixed", () => {
    const fixtures: VirtualSourceFile[] = [
      {
        file: "lib/fixed.ts",
        content: [
          'import * as SecureStore from "expo-secure-store";',
          "export async function save() {",
          '  await SecureStore.setItemAsync("k", "v", { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY });',
          "}",
        ].join("\n"),
      },
    ];
    const result = auditKeychainAccessibility(fixtures, {
      'lib/fixed.ts::save::"k"#0': { trackerId: "SEC-34", reason: "Now fixed." },
    });
    expect(result.unexpectedViolations).toEqual([]);
    expect(result.staleAllowlistIds).toEqual(['lib/fixed.ts::save::"k"#0']);
  });
});
