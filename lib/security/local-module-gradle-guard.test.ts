import { readdirSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(__dirname, "..", "..");

function localModuleGradles(): string[] {
  const root = path.join(repoRoot, "modules");
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(root, entry.name, "android", "build.gradle"))
    .filter((file) => existsSync(file));
}

function undefinedSafeExtGet(source: string): boolean {
  const uses = /\bsafeExtGet\s*\(/.test(source);
  const defines = /\b(?:def|fun)\s+safeExtGet\s*\(/.test(source);
  return uses && !defines;
}

describe("local Expo module Gradle guard", () => {
  it("detects safeExtGet calls that the module does not define", () => {
    expect(undefinedSafeExtGet("compileSdkVersion safeExtGet('compileSdkVersion', 35)")).toBe(true);
    expect(
      undefinedSafeExtGet("def safeExtGet(prop, fallback) { fallback }\ncompileSdkVersion safeExtGet('compileSdkVersion', 35)"),
    ).toBe(false);
    expect(undefinedSafeExtGet("plugins { id 'expo-module-gradle-plugin' }")).toBe(false);
  });

  it("rejects local module build.gradle files that call undefined safeExtGet", () => {
    const files = localModuleGradles();
    expect(files.length).toBeGreaterThan(0);
    const bad = files.filter((file) => undefinedSafeExtGet(readFileSync(file, "utf8")));
    expect(bad.map((file) => path.relative(repoRoot, file))).toEqual([]);
  });
});
