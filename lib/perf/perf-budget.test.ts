import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  evaluateBudget,
  findReleaseArm64Apks,
  main as runPerfBudget,
  measureExportOutput,
} from "@/scripts/perf-budget.mjs";
import { requireGeneratedPathOrSkipLocally } from "@/lib/test/ci-env-guard";

const tempDirs: string[] = [];
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("perf-budget guard (PERF-24)", () => {
  it("passes within +5% and fails above +5%", () => {
    const exact = evaluateBudget("bundle.android.hermes", 10_000_000, 10_000_000, 0.05);
    expect(exact.status).toBe("pass");
    expect(exact.deltaPct).toBe(0);

    const within = evaluateBudget("bundle.android.hermes", 10_500_000, 10_000_000, 0.05);
    expect(within.status).toBe("pass");
    expect(within.deltaPct).toBe(5);

    const over = evaluateBudget("bundle.android.hermes", 10_500_001, 10_000_000, 0.05);
    expect(over.status).toBe("fail");
    expect(over.message).toContain("OVER BUDGET");

    const invalid = evaluateBudget("bundle.android.hermes", 100, 0, 0.05);
    expect(invalid.status).toBe("fail");
  });

  it("measures Expo export bundles and assets from a synthetic directory", () => {
    const dir = makeTempDir("gdot-export-syn-");
    mkdirSync(path.join(dir, "_expo", "static", "js", "android"), { recursive: true });
    mkdirSync(path.join(dir, "assets"), { recursive: true });
    writeFileSync(path.join(dir, "_expo", "static", "js", "android", "index.hbc"), Buffer.alloc(1234));
    writeFileSync(path.join(dir, "assets", "font.ttf"), Buffer.alloc(567));

    const m = measureExportOutput(dir, "android");
    expect(m.bundleBytes).toBe(1234);
    expect(m.assetBytes).toBe(567);
    expect(m.bundleFiles).toEqual(["index.hbc"]);
  });

  it("skips missing APKs by default and fails when --require-apk is passed", () => {
    const repo = makeTempDir("gdot-apk-syn-");
    writeFileSync(
      path.join(repo, "perf-budgets.json"),
      JSON.stringify({
        maxGrowthRatio: 0.05,
        bundles: {},
        apks: { intranet: { bytes: 1000 } },
      }),
    );

    expect(findReleaseArm64Apks(repo)).toEqual({});
    expect(runPerfBudget(["--apk-only", "--json"], repo)).toBe(0);
    expect(runPerfBudget(["--apk-only", "--require-apk", "--json"], repo)).toBe(1);

    // Positive APK check within +5%
    const relDir = path.join(repo, "android", "app", "build", "outputs", "apk", "intranet", "release");
    mkdirSync(relDir, { recursive: true });
    writeFileSync(path.join(relDir, "app-intranet-arm64-v8a-release.apk"), Buffer.alloc(1040));
    expect(runPerfBudget(["--apk-only", "--require-apk", "--json"], repo)).toBe(0);

    // Negative APK check over +5%
    writeFileSync(path.join(relDir, "app-intranet-arm64-v8a-release.apk"), Buffer.alloc(1100));
    expect(runPerfBudget(["--apk-only", "--require-apk", "--json"], repo)).toBe(1);
  });

  it("measures the shipped Hermes form with external source maps", () => {
    const script = readFileSync(path.resolve(__dirname, "..", "..", "scripts", "perf-budget.mjs"), "utf8");
    expect(script).toContain('"--source-maps", "external"');

    const gradlePlugin = readFileSync(
      path.resolve(
        __dirname,
        "..",
        "..",
        "node_modules/@react-native/gradle-plugin/react-native-gradle-plugin/src/main/kotlin/com/facebook/react/ReactExtension.kt",
      ),
      "utf8",
    );
    expect(gradlePlugin).toContain('convention(listOf("-O", "-output-source-map"))');

    const appGradlePath = path.resolve(__dirname, "..", "..", "android", "app", "build.gradle");
    // Missing generated android/ fails on CI instead of a bare ENOENT; skips locally.
    if (!requireGeneratedPathOrSkipLocally(appGradlePath, "generated android/app/build.gradle")) return;
    const appGradle = readFileSync(appGradlePath, "utf8");
    const override = appGradle.match(/^\s*hermesFlags\s*=\s*(\[[^\]]*\])/m);
    if (override) expect(override[1]).toContain("-output-source-map");

    const xcode = readFileSync(
      path.resolve(__dirname, "..", "..", "node_modules/react-native/scripts/react-native-xcode.sh"),
      "utf8",
    );
    expect(xcode).toContain("-output-source-map");
  });

});
