import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkAllowlistCaps, formatAllowlistCapIssues } from "@/lib/security/allowlist-caps";
import {
  auditFileSizes,
  collectFileSizeSourceFiles,
  countLines,
  MAX_SOURCE_FILE_LINES,
  type VirtualFileEntry,
} from "./file-size-guard";
import { FILE_SIZE_ALLOWLIST, FILE_SIZE_ALLOWLIST_CAPS } from "./file-size-guard.allowlist";

const repoRoot = path.resolve(__dirname, "../..");

function linesOf(n: number): string {
  return Array.from({ length: n }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n";
}

describe("PERF-20 regression guard: source file line-count ceiling", () => {
  it("real repository has no new oversized files, no ceiling regressions, and no stale entries", () => {
    const files = collectFileSizeSourceFiles(repoRoot);
    const result = auditFileSizes(files, FILE_SIZE_ALLOWLIST, MAX_SOURCE_FILE_LINES);
    expect(result.scannedCount).toBeGreaterThan(50);
    expect(
      result.newOversized.map((f) => `${f.file}: ${f.lines} > ${f.ceiling}`),
    ).toEqual([]);
    expect(
      result.grewPastCeiling.map((f) => `${f.file}: ${f.lines} > ${f.ceiling}`),
    ).toEqual([]);
    expect(result.staleAllowlistFiles).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("refactored PERF-20 targets and their new modules are all <= 800 lines", () => {
    const files = collectFileSizeSourceFiles(repoRoot);
    const refactored = files.filter(
      (f) =>
        f.file === "components/chat/room-composer.tsx" ||
        f.file.startsWith("components/chat/composer/") ||
        f.file === "lib/db/kek-manager.ts" ||
        f.file.startsWith("lib/db/kek/") ||
        f.file === "lib/session/sync-service.ts" ||
        f.file.startsWith("lib/session/sync/"),
    );
    expect(refactored.length).toBeGreaterThanOrEqual(20);
    for (const f of refactored) {
      expect(countLines(f.content), f.file).toBeLessThanOrEqual(MAX_SOURCE_FILE_LINES);
    }
  });

  it("allow-list matches exact per-tracker-ID caps", () => {
    const result = checkAllowlistCaps(
      Object.values(FILE_SIZE_ALLOWLIST).map((e) => e.trackerId),
      FILE_SIZE_ALLOWLIST_CAPS,
    );
    expect(formatAllowlistCapIssues(result)).toEqual([]);
  });

  it("flags new oversized files, growth past ceiling, and stale allow-list entries on synthetic fixtures", () => {
    const fixtures: VirtualFileEntry[] = [
      { file: "lib/ok.ts", content: linesOf(800) },
      { file: "lib/too-big.ts", content: linesOf(801) },
      { file: "lib/legacy-grew.ts", content: linesOf(950) },
      { file: "lib/legacy-shrunk.ts", content: linesOf(750) },
      { file: "modules/demo/src/big-mod.ts", content: linesOf(805) },
      { file: "lib/ignored.test.ts", content: linesOf(1200) },
      { file: "lib/__tests__/helper.tsx", content: linesOf(1200) },
      { file: "lib/generated/schema.ts", content: linesOf(1200) },
      { file: "lib/foo.generated.ts", content: linesOf(1200) },
    ];
    const result = auditFileSizes(fixtures, {
      "lib/legacy-grew.ts": { trackerId: "PERF-20", maxLines: 900, reason: "Test." },
      "lib/legacy-shrunk.ts": { trackerId: "PERF-20", maxLines: 900, reason: "Now under limit." },
      "lib/deleted.ts": { trackerId: "PERF-20", maxLines: 900, reason: "Removed." },
    });
    expect(result.ok).toBe(false);
    expect(result.newOversized.map((f) => f.file)).toEqual([
      "lib/too-big.ts",
      "modules/demo/src/big-mod.ts",
    ]);
    expect(result.grewPastCeiling.map((f) => f.file)).toEqual(["lib/legacy-grew.ts"]);
    expect(result.staleAllowlistFiles).toEqual(["lib/deleted.ts", "lib/legacy-shrunk.ts"]);
  });

  it("handles CRLF, missing trailing newline, and empty content accurately", () => {
    expect(countLines("")).toBe(0);
    expect(countLines("a\nb\nc")).toBe(3);
    expect(countLines("a\nb\nc\n")).toBe(3);
    expect(countLines("a\r\nb\r\n")).toBe(2);
  });
});
