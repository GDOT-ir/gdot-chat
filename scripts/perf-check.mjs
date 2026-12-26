#!/usr/bin/env node
// GDOT custom performance regression gate (local + CI).
// Runs Vitest performance guards (SQLite query plans, FlatList ban, budget/CI unit tests),
// .NET performance guards (hot-endpoint SQL query counts, EF index check, unbounded-list check),
// and bundle size budgets (scripts/perf-budget.mjs).
//
// Usage: node scripts/perf-check.mjs [--skip-dotnet] [--skip-vitest] [--skip-bundle] [--skip-ios] [--json]

import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..");

export const VITEST_PERF_SUITES = Object.freeze([
  "lib/perf/sqlite-query-plans.test.ts",
  "lib/perf/flatlist-ban.test.ts",
  "lib/perf/file-size-guard.test.ts",
  "lib/perf/perf-budget.test.ts",
  "lib/perf/perf-ci.test.ts",
  "lib/security/noble-crypto-guard.test.ts",
  "lib/perf/decrypted-image-cache-guard.test.ts",
  "lib/perf/select-star-guard.test.ts",
]);

export const DOTNET_PERF_FILTER = "FullyQualifiedName~GdotChat.Tests.Performance";

export function parseArgs(argv) {
  const flags = new Set(argv);
  return {
    json: flags.has("--json"),
    skipVitest: flags.has("--skip-vitest"),
    skipDotnet: flags.has("--skip-dotnet"),
    skipBundle: flags.has("--skip-bundle"),
    skipIos: flags.has("--skip-ios"),
  };
}

function runCommand(label, cmd, cmdArgs, cwd) {
  const started = Date.now();
  const res = spawnSync(cmd, cmdArgs, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const ms = Date.now() - started;
  const ok = res.status === 0;
  return {
    label,
    ok,
    exitCode: res.status ?? -1,
    durationMs: ms,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

export function main(argv = process.argv.slice(2), repoRoot = DEFAULT_REPO_ROOT) {
  const args = parseArgs(argv);
  const steps = [];

  if (!args.skipVitest) {
    steps.push(
      runCommand(
        "vitest:perf-guards",
        "npx",
        ["vitest", "run", ...VITEST_PERF_SUITES],
        repoRoot,
      ),
    );
  }

  if (!args.skipDotnet) {
    steps.push(
      runCommand(
        "dotnet:perf-guards",
        "dotnet",
        [
          "test",
          "server/GdotChat.Tests/GdotChat.Tests.csproj",
          "--no-restore",
          "--filter",
          DOTNET_PERF_FILTER,
        ],
        repoRoot,
      ),
    );
  }

  if (!args.skipBundle) {
    const budgetArgs = ["scripts/perf-budget.mjs", "--bundle-only"];
    if (args.skipIos) budgetArgs.push("--skip-ios");
    steps.push(runCommand("bundle:size-budget", "node", budgetArgs, repoRoot));
  }

  const allOk = steps.every((s) => s.ok);
  if (args.json) {
    console.log(JSON.stringify({ ok: allOk, steps }, null, 2));
  } else {
    console.log("GDOT Performance Regression Gate");
    console.log("================================");
    for (const s of steps) {
      const tag = s.ok ? "PASS" : "FAIL";
      console.log(`[${tag}] ${s.label} (${(s.durationMs / 1000).toFixed(1)}s)`);
      if (!s.ok) {
        if (s.stdout.trim()) console.log(s.stdout.trim().slice(-2500));
        if (s.stderr.trim()) console.error(s.stderr.trim().slice(-2500));
      }
    }
    const passed = steps.filter((s) => s.ok).length;
    console.log(`Summary: ${passed}/${steps.length} passed`);
  }
  return allOk ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  process.exit(main());
}
