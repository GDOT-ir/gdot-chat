#!/usr/bin/env node
// GDOT Chat bundle & APK size budget guard (PERF-24).
// Hermes is measured with external source maps, matching the Android release build
// (-output-source-map), so embedded debug info is not counted.
// Measures Expo Hermes/JS bundle + total asset bytes in a temp dir outside the repo
// and checks arm64-v8a release APKs when present.
//
// Usage: node scripts/perf-budget.mjs [--bundle-only] [--apk-only] [--skip-ios] [--require-apk] [--json]

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..");

export function parseArgs(argv) {
  const flags = new Set(argv);
  const bundleOnly = flags.has("--bundle-only");
  const apkOnly = flags.has("--apk-only");
  return {
    json: flags.has("--json"),
    checkBundle: !apkOnly,
    checkApk: !bundleOnly,
    skipIos: flags.has("--skip-ios"),
    requireApk: flags.has("--require-apk"),
  };
}

export function sumDirectoryBytes(dir) {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += sumDirectoryBytes(full);
    else if (entry.isFile()) total += statSync(full).size;
  }
  return total;
}

export function measureExportOutput(exportDir, platform) {
  const jsDir = path.join(exportDir, "_expo", "static", "js", platform);
  if (!existsSync(jsDir)) {
    throw new Error(`Expected Expo JS bundle directory missing: ${jsDir}`);
  }
  const bundles = readdirSync(jsDir).filter((f) => /\.(hbc|js)$/.test(f));
  if (bundles.length === 0) {
    throw new Error(`No .hbc or .js bundle found in ${jsDir}`);
  }
  const bundleBytes = bundles.reduce((acc, f) => acc + statSync(path.join(jsDir, f)).size, 0);
  const assetBytes = sumDirectoryBytes(path.join(exportDir, "assets"));
  return { bundleBytes, assetBytes, bundleFiles: bundles.sort() };
}

export function findReleaseArm64Apks(repoRoot) {
  const apkBase = path.join(repoRoot, "android", "app", "build", "outputs", "apk");
  const found = {};
  if (!existsSync(apkBase)) return found;
  for (const flavor of readdirSync(apkBase, { withFileTypes: true })) {
    if (!flavor.isDirectory()) continue;
    const relDir = path.join(apkBase, flavor.name, "release");
    if (!existsSync(relDir)) continue;
    const arm64 = readdirSync(relDir).find((f) => f.includes("arm64-v8a") && f.endsWith(".apk"));
    if (arm64) {
      found[flavor.name] = {
        path: path.relative(repoRoot, path.join(relDir, arm64)).replace(/\\/g, "/"),
        bytes: statSync(path.join(relDir, arm64)).size,
      };
    }
  }
  return found;
}

export function evaluateBudget(label, actualBytes, baselineBytes, maxGrowthRatio) {
  if (!Number.isFinite(baselineBytes) || baselineBytes <= 0) {
    return {
      label,
      status: "fail",
      actualBytes,
      baselineBytes,
      limitBytes: 0,
      deltaPct: 0,
      message: `${label}: invalid baseline budget (${baselineBytes})`,
    };
  }
  const limitBytes = Math.floor(baselineBytes * (1 + maxGrowthRatio));
  const deltaPct = Number((((actualBytes - baselineBytes) / baselineBytes) * 100).toFixed(2));
  const ok = actualBytes <= limitBytes;
  return {
    label,
    status: ok ? "pass" : "fail",
    actualBytes,
    baselineBytes,
    limitBytes,
    deltaPct,
    message: ok
      ? `${label}: ${actualBytes.toLocaleString()} B (baseline ${baselineBytes.toLocaleString()} B, limit ${limitBytes.toLocaleString()} B, delta ${deltaPct >= 0 ? "+" : ""}${deltaPct}%)`
      : `${label}: OVER BUDGET ${actualBytes.toLocaleString()} B > limit ${limitBytes.toLocaleString()} B (baseline ${baselineBytes.toLocaleString()} B, +${deltaPct}% > +${(maxGrowthRatio * 100).toFixed(1)}%)`,
  };
}

export function runExpoExport(repoRoot, platform) {
  const outDir = mkdtempSync(path.join(tmpdir(), `gdot-perf-${platform}-`));
  try {
    execFileSync(
      "npx",
      ["expo", "export", "--platform", platform, "--source-maps", "external", "--output-dir", outDir],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          EXPO_PUBLIC_API_URL: process.env.EXPO_PUBLIC_API_URL || "http://127.0.0.1:5066/v1",
          CI: "true",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    return measureExportOutput(outDir, platform);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

export function loadBudgets(repoRoot) {
  const file = path.join(repoRoot, "perf-budgets.json");
  return JSON.parse(readFileSync(file, "utf8"));
}

export function main(argv = process.argv.slice(2), repoRoot = DEFAULT_REPO_ROOT) {
  const args = parseArgs(argv);
  const budgets = loadBudgets(repoRoot);
  const ratio = budgets.maxGrowthRatio ?? 0.05;
  const checks = [];

  if (args.checkBundle) {
    const platforms = args.skipIos ? ["android"] : ["android", "ios"];
    for (const platform of platforms) {
      const cfg = budgets.bundles?.[platform];
      if (!cfg) {
        checks.push({
          label: `bundle.${platform}`,
          status: "fail",
          message: `bundle.${platform}: missing entry in perf-budgets.json`,
        });
        continue;
      }
      const measured = runExpoExport(repoRoot, platform);
      checks.push(evaluateBudget(`bundle.${platform}.hermes`, measured.bundleBytes, cfg.bundleBytes, ratio));
      checks.push(evaluateBudget(`bundle.${platform}.assets`, measured.assetBytes, cfg.assetBytes, ratio));
    }
  }

  if (args.checkApk) {
    const expectedApks = budgets.apks ?? {};
    const foundApks = findReleaseArm64Apks(repoRoot);
    const flavors = Object.keys(expectedApks).sort();
    if (Object.keys(foundApks).length === 0) {
      if (args.requireApk) {
        checks.push({
          label: "apk.arm64-v8a",
          status: "fail",
          message: "apk.arm64-v8a: no release APKs found under android/app/build/outputs/apk/*/release/ (--require-apk set)",
        });
      } else {
        checks.push({
          label: "apk.arm64-v8a",
          status: "skip",
          message: "apk.arm64-v8a: skipped (no release APKs built under android/app/build/outputs/apk/*/release/)",
        });
      }
    } else {
      for (const flavor of flavors) {
        const apk = foundApks[flavor];
        if (!apk) {
          checks.push({
            label: `apk.${flavor}.arm64-v8a`,
            status: args.requireApk ? "fail" : "skip",
            message: `apk.${flavor}.arm64-v8a: ${args.requireApk ? "missing" : "skipped (not built)"}`,
          });
          continue;
        }
        checks.push(evaluateBudget(`apk.${flavor}.arm64-v8a`, apk.bytes, expectedApks[flavor].bytes, ratio));
      }
    }
  }

  const failed = checks.some((c) => c.status === "fail");
  if (args.json) {
    console.log(JSON.stringify({ ok: !failed, maxGrowthRatio: ratio, checks }, null, 2));
  } else {
    for (const c of checks) {
      const tag = c.status === "pass" ? "PASS" : c.status === "skip" ? "SKIP" : "FAIL";
      console.log(`[${tag}] ${c.message}`);
    }
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  process.exit(main());
}
