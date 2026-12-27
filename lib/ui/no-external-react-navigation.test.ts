/**
 * Static guard against the duplicate React Navigation bug.
 *
 * Expo Router 58 vendors its own copy of React Navigation (contexts, NavigationContainer,
 * navigators). Any runtime import from the standalone "@react-navigation/*" packages talks to a
 * different copy: navigators crash with "Couldn't register the navigator", ThemeProvider writes to
 * the wrong theme, and hooks such as useFocusEffect look for a navigation object that is not there.
 * Only type-only imports (erased at compile time) are allowed.
 */
import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const SCAN_DIRS = ["app", "components", "hooks", "lib", "stores", "constants"];

function walk(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|js|jsx)$/.test(ent.name) && !/\.test\.(ts|tsx|js|jsx)$/.test(ent.name)) out.push(full);
  }
  return out;
}

/** Removes comments so commented-out examples do not count as imports. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

/**
 * Returns runtime references to "@react-navigation/*": value imports, re-exports, require() and
 * dynamic import(). "import type ..." / "export type ..." and clauses whose specifiers are all
 * "type X" are erased by TypeScript and therefore allowed.
 */
export function findRuntimeReactNavigationRefs(source: string): string[] {
  const src = stripComments(source);
  const hits: string[] = [];
  const staticRe = /\b(import|export)\s+(type\s+)?([^;'"]*?)\s*from\s*["'](@react-navigation\/[^"']+)["']/g;
  for (const m of src.matchAll(staticRe)) {
    const [, , typeKeyword, clause] = m;
    if (typeKeyword) continue;
    const named = clause!.match(/\{([^}]*)\}/);
    const outsideBraces = clause!.replace(/\{[^}]*\}/, "").replace(/,/g, "").trim();
    if (named && outsideBraces === "") {
      const specs = named[1]!.split(",").map((s) => s.trim()).filter(Boolean);
      if (specs.length > 0 && specs.every((s) => /^type\s+/.test(s))) continue;
    }
    hits.push(m[0].trim());
  }
  const sideEffectRe = /\bimport\s*["'](@react-navigation\/[^"']+)["']/g;
  for (const m of src.matchAll(sideEffectRe)) hits.push(m[0].trim());
  const callRe = /\b(?:require|import)\s*\(\s*["'](@react-navigation\/[^"']+)["']\s*\)/g;
  for (const m of src.matchAll(callRe)) hits.push(m[0].trim());
  return hits;
}

describe("no runtime imports from standalone @react-navigation/* packages", () => {
  const files = SCAN_DIRS.flatMap((d) => walk(path.join(REPO_ROOT, d)));

  it("scans the app source", () => {
    expect(files.length).toBeGreaterThan(50);
  });

  it("finds no runtime @react-navigation/* import in app/, components/, hooks/, lib/, stores/, constants/", () => {
    const offenders = files
      .map((f) => ({ file: path.relative(REPO_ROOT, f), hits: findRuntimeReactNavigationRefs(fs.readFileSync(f, "utf8")) }))
      .filter((x) => x.hits.length > 0);
    expect(offenders).toEqual([]);
  });

  it("detects runtime imports but allows type-only imports", () => {
    expect(findRuntimeReactNavigationRefs('import { useFocusEffect } from "@react-navigation/native";')).toHaveLength(1);
    expect(findRuntimeReactNavigationRefs('import { createMaterialTopTabNavigator } from "@react-navigation/material-top-tabs";')).toHaveLength(1);
    expect(findRuntimeReactNavigationRefs('import { DarkTheme, type Theme } from "@react-navigation/native";')).toHaveLength(1);
    expect(findRuntimeReactNavigationRefs('const x = require("@react-navigation/native");')).toHaveLength(1);
    expect(findRuntimeReactNavigationRefs('const x = await import("@react-navigation/core");')).toHaveLength(1);
    expect(findRuntimeReactNavigationRefs('export { useTheme } from "@react-navigation/native";')).toHaveLength(1);
    expect(findRuntimeReactNavigationRefs('import "@react-navigation/native";')).toHaveLength(1);
    expect(findRuntimeReactNavigationRefs('import type { Theme } from "@react-navigation/native";')).toHaveLength(0);
    expect(findRuntimeReactNavigationRefs('import { type Theme, type Theme as T } from "@react-navigation/native";')).toHaveLength(0);
    expect(findRuntimeReactNavigationRefs('// import { useFocusEffect } from "@react-navigation/native";')).toHaveLength(0);
    expect(findRuntimeReactNavigationRefs('import { useFocusEffect } from "expo-router";')).toHaveLength(0);
  });
});
