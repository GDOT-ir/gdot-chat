/**
 * Release console-stripping security:check guard:
 * Prevents direct console.* calls in shipped app code so Android logcat / iOS Console
 * never receive device ids, message ids, or error details in release builds.
 *
 * All app logging must go through @/lib/ui/logger (no-op when __DEV__ is false).
 * Frozen by-design allowlist contains ONLY the logger wrapper itself (verified by
 * lib/ui/logger.test.ts). Zero finding-based exceptions.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../..");

const SCAN_ROOTS = Object.freeze([
  "app",
  "components",
  "lib",
  "hooks",
  "stores",
  "modules",
]);

/** Frozen by-design allowlist: ONLY the dev-only logger implementation (tested by lib/ui/logger.test.ts). */
export const ALLOWED_CONSOLE_FILES = Object.freeze({
  "lib/ui/logger.ts":
    "By-design dev-only logger wrapper; lib/ui/logger.test.ts verifies strict no-op when __DEV__ is false.",
});

const CONSOLE_CALL_RE = /\bconsole\.(?:log|warn|error|info|debug|trace)\s*\(/;
const CODE_EXT_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/;
const TEST_FILE_RE = /\.(?:test|spec)\.(?:ts|tsx|js|jsx|mjs|cjs)$/;

function walkFiles(dirRel: string, out: string[]): void {
  const abs = path.join(REPO_ROOT, dirRel);
  let entries;
  try {
    entries = readdirSync(abs, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const rel = `${dirRel}/${entry.name}`;
    if (entry.isDirectory()) {
      if (
        entry.name === "node_modules" ||
        entry.name === "build" ||
        entry.name === "ios-smoke" ||
        rel === "lib/test"
      ) {
        continue;
      }
      walkFiles(rel, out);
    } else if (entry.isFile() && CODE_EXT_RE.test(entry.name) && !TEST_FILE_RE.test(entry.name)) {
      out.push(rel);
    }
  }
}

export function scanForDirectConsoleCalls(
  file: string,
  source: string,
  allowlist: Readonly<Record<string, string>> = ALLOWED_CONSOLE_FILES,
): { file: string; line: number; snippet: string }[] {
  if (file in allowlist) return [];
  const lines = source.split("\n");
  const hits: { file: string; line: number; snippet: string }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (CONSOLE_CALL_RE.test(line)) {
      hits.push({ file, line: i + 1, snippet: line.trim() });
    }
  }
  return hits;
}

describe("no direct console.* in shipped app code guard", () => {
  it("contains only the tested logger wrapper in the frozen allowlist", () => {
    expect(Object.keys(ALLOWED_CONSOLE_FILES)).toEqual(["lib/ui/logger.ts"]);
  });

  it("finds zero direct console.* calls across all shipped app source files", () => {
    const files: string[] = [];
    for (const root of SCAN_ROOTS) walkFiles(root, files);
    const violations: { file: string; line: number; snippet: string }[] = [];
    for (const rel of files) {
      const src = readFileSync(path.join(REPO_ROOT, rel), "utf8");
      violations.push(...scanForDirectConsoleCalls(rel, src));
    }
    expect(violations).toEqual([]);
  });

  it("rejects direct console.log, console.warn, and console.error in non-allowlisted files", () => {
    const sample = [
      'console.log("leaked");',
      'console.warn("leaked");',
      'console.error("leaked");',
    ].join("\n");
    expect(scanForDirectConsoleCalls("lib/session/foo.ts", sample)).toHaveLength(3);
  });
});
