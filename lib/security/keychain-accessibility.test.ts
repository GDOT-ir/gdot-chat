import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkAllowlistCaps, formatAllowlistCapIssues } from "./allowlist-caps";
import {
  auditKeychainAccessibility,
  collectKeychainSourceFiles,
  SECURE_STORE_WRITE_APIS,
  type VirtualSourceFile,
} from "./keychain-accessibility";
import {
  KEYCHAIN_ACCESSIBILITY_ALLOWLIST,
  KEYCHAIN_ACCESSIBILITY_ALLOWLIST_CAPS,
} from "./keychain-accessibility.allowlist";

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

  it("allow-list matches exact per-tracker-ID caps", () => {
    const result = checkAllowlistCaps(
      Object.values(KEYCHAIN_ACCESSIBILITY_ALLOWLIST).map((e) => e.trackerId),
      KEYCHAIN_ACCESSIBILITY_ALLOWLIST_CAPS,
    );
    expect(formatAllowlistCapIssues(result)).toEqual([]);
  });

  it("covers every set* write API exported by the installed expo-secure-store types", () => {
    const dtsPath = path.join(repoRoot, "node_modules/expo-secure-store/build/SecureStore.d.ts");
    expect(existsSync(dtsPath), "expo-secure-store type definitions must be installed").toBe(true);
    const dts = readFileSync(dtsPath, "utf8");
    const exportedSetFns = [...dts.matchAll(/^export declare function (set\w+)\(/gm)].map((m) => m[1]!).sort();
    expect(exportedSetFns).toEqual([...SECURE_STORE_WRITE_APIS].sort());
  });

  it("allows direct, local-constant, and cross-file-constant *_THIS_DEVICE_ONLY options for async and sync writes", () => {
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
          'import { setItemAsync as writeSecure, setItem as writeSync, WHEN_PASSCODE_SET_THIS_DEVICE_ONLY } from "expo-secure-store";',
          'import { SHARED_OPTS } from "@/lib/opts";',
          "const LOCAL_OPTS = { keychainAccessible: WHEN_PASSCODE_SET_THIS_DEVICE_ONLY } as SecureStore.SecureStoreOptions;",
          "export async function saveAll() {",
          '  await SecureStore.setItemAsync("a", "1", { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY });',
          '  await SecureStore.setItemAsync("b", "2", LOCAL_OPTS);',
          '  await SecureStore.setItemAsync("c", "3", SHARED_OPTS);',
          '  await writeSecure("d", "4", { keychainAccessible: SecureStore.WHEN_PASSCODE_SET_THIS_DEVICE_ONLY });',
          '  SecureStore.setItem("e", "5", { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY });',
          '  writeSync("f", "6", SHARED_OPTS);',
          "}",
        ].join("\n"),
      },
    ];
    const result = auditKeychainAccessibility(fixtures, {});
    expect(result.findings).toHaveLength(6);
    expect(result.violations).toEqual([]);
    expect(result.unexpectedViolations).toEqual([]);
  });

  it("flags missing options, missing property, and weaker accessibility constants on both async and sync writes", () => {
    const fixtures: VirtualSourceFile[] = [
      {
        file: "lib/bad.ts",
        content: [
          'import * as SecureStore from "expo-secure-store";',
          'import { setItem as writeSync } from "expo-secure-store";',
          "export async function writeWeak() {",
          '  await SecureStore.setItemAsync("k1", "v");',
          '  await SecureStore.setItemAsync("k2", "v", { requireAuthentication: true });',
          '  await SecureStore.setItemAsync("k3", "v", { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK });',
          '  await SecureStore.setItemAsync("k4", "v", { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY });',
          '  await SecureStore.setItemAsync("k5", "v", { keychainAccessible: SecureStore.ALWAYS });',
          '  SecureStore.setItem("k6", "v");',
          '  writeSync("k7", "v", { keychainAccessible: SecureStore.WHEN_UNLOCKED });',
          "}",
        ].join("\n"),
      },
    ];
    const result = auditKeychainAccessibility(fixtures, {});
    expect(result.unexpectedViolations).toHaveLength(7);
    expect(result.unexpectedViolations.map((v) => v.keyExpr)).toEqual([
      '"k1"',
      '"k2"',
      '"k3"',
      '"k4"',
      '"k5"',
      '"k6"',
      '"k7"',
    ]);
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

  it("allows AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY strictly for the SEC-44 non-secret auth identifier writes", () => {
    const fixtures: VirtualSourceFile[] = [
      {
        file: "lib/session/auth-store.ts",
        content: [
          'import * as SecureStore from "expo-secure-store";',
          'const USER_ID_KEY = "gdot.auth.userId";',
          'const DEVICE_ID_KEY = "gdot.auth.deviceId";',
          'const TOKEN_KEY = "gdot.auth.notify";',
          "const ID_OPTS = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };",
          "export class AuthStore {",
          "  async setTokens() {",
          '    await SecureStore.setItemAsync(USER_ID_KEY, "u", ID_OPTS);',
          '    await SecureStore.setItemAsync(DEVICE_ID_KEY, "d", ID_OPTS);',
          '    await SecureStore.setItemAsync(TOKEN_KEY, "secret", ID_OPTS);',
          "  }",
          "}",
        ].join("\n"),
      },
    ];
    const result = auditKeychainAccessibility(fixtures, {});
    expect(result.unexpectedViolations.map((v) => v.keyExpr)).toEqual(["TOKEN_KEY"]);
  });
});
