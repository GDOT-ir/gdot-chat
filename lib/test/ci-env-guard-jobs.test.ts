import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import { VITEST_SECURITY_SUITES } from "../../scripts/security-check.mjs";
import { ENV_DEPENDENT_UNIT_TESTS, PERF_WORKFLOW_UNIT_TESTS } from "./vitest-suites";

// Every CI job that runs a unit test guarded by lib/test/ci-env-guard.ts must prepare the
// inputs that guard needs (generated android/ and ios/ projects, pinned libsignal artifacts,
// local Postgres). Otherwise, on CI, the guard turns the missing input into a failure.
// This test walks every workflow job so a gap in one job cannot hide behind another job.

const repoRoot = path.resolve(__dirname, "..", "..");
const workflowDir = path.join(repoRoot, ".github", "workflows");

type Input = "android" | "ios" | "libsignal" | "postgres";
type Step = { run?: string; uses?: string };
type Job = { steps?: Step[]; services?: Record<string, { ports?: unknown }> };
type Workflow = { jobs?: Record<string, Job> };

/** Guarded test files and the inputs their ci-env-guard calls need. */
const GUARDED_TEST_INPUTS: Record<string, readonly Input[]> = {
  "lib/db/messages-fts-029.sqlite.test.ts": ["android", "ios"],
  "lib/intranet/android-manifest-sec29.test.ts": ["android"],
  "lib/intranet/build-scripts.test.ts": ["android", "libsignal"],
  "lib/intranet/outbound-audit.test.ts": ["android"],
  "lib/intranet/with-gdot-intranet.test.ts": ["android"],
  "lib/perf/perf-budget.test.ts": ["android"],
  "lib/push/battery-exemption-sec29.test.ts": ["android"],
  "lib/test/app-identity.test.ts": ["android", "ios"],
  "lib/test/e2e-local-postgres.test.ts": ["postgres"],
  "lib/test/release-hardening.test.ts": ["android", "ios"],
};

function listTestFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listTestFiles(full, out);
    else if (/\.test\.tsx?$/.test(entry.name)) out.push(path.relative(repoRoot, full));
  }
  return out;
}

/** Test files that import the guard, except the guard's own unit test (which uses temp paths). */
function guardedTestFiles(): string[] {
  const roots = ["lib", "components", "hooks", "app", "__tests__"].map((d) => path.join(repoRoot, d));
  const files: string[] = [];
  for (const root of roots) {
    try {
      listTestFiles(root, files);
    } catch {
      // Optional directory.
    }
  }
  return files
    .filter((f) => f !== "lib/test/ci-env-guard.test.ts" && f !== "lib/test/ci-env-guard-jobs.test.ts")
    .filter((f) => /ci-env-guard/.test(readFileSync(path.join(repoRoot, f), "utf8")))
    .sort();
}

const PERF_SUITES: readonly string[] = (() => {
  const src = readFileSync(path.join(repoRoot, "scripts", "perf-check.mjs"), "utf8");
  const block = src.match(/VITEST_PERF_SUITES\s*=\s*(?:Object\.freeze\()?\[([\s\S]*?)\]/);
  if (!block) throw new Error("Could not read VITEST_PERF_SUITES from scripts/perf-check.mjs");
  return [...block[1]!.matchAll(/"([^"]+\.test\.ts)"/g)].map((m) => m[1]!);
})();


/** Which unit test files a job runs, based on the commands in its steps. */
function testsRunByJob(job: Job): { files: Set<string>; all: boolean } {
  const files = new Set<string>();
  let all = false;
  for (const step of job.steps ?? []) {
    const run = step.run ?? "";
    if (/npm run test:native\b/.test(run)) for (const f of ENV_DEPENDENT_UNIT_TESTS) files.add(f);
    if (/npm run test:client\b/.test(run)) {
      // Client suite: everything except the env-dependent and perf-workflow tests.
      all = true;
    }
    if (/npm (run )?test\s*($|\n)/.test(run) || /npx vitest run\s*($|\n)/.test(run)) all = true;
    if (/npm run security:check\b/.test(run)) for (const f of VITEST_SECURITY_SUITES as readonly string[]) files.add(f);
    if (/npm run perf:check\b/.test(run)) for (const f of PERF_SUITES) files.add(f);
    for (const m of run.matchAll(/npx vitest run ([^\n]+)/g)) {
      for (const tok of m[1]!.trim().split(/\s+/)) if (tok.endsWith(".test.ts")) files.add(tok);
    }
  }
  if (all) {
    // Mark "runs the client suite or everything": guarded files are included only if not excluded.
    const runsClient = (job.steps ?? []).some((s) => /npm run test:client\b/.test(s.run ?? ""));
    const runsAll = (job.steps ?? []).some((s) =>
      /npm (run )?test\s*($|\n)/.test(s.run ?? "") || /npx vitest run\s*($|\n)/.test(s.run ?? ""),
    );
    for (const f of Object.keys(GUARDED_TEST_INPUTS)) {
      const excludedByClient =
        runsClient && !runsAll &&
        ([...ENV_DEPENDENT_UNIT_TESTS, ...PERF_WORKFLOW_UNIT_TESTS] as readonly string[]).includes(f);
      if (!excludedByClient) files.add(f);
    }
  }
  return { files, all };
}

function preparedInputs(job: Job): Set<Input> {
  const prepared = new Set<Input>();
  const runs = (job.steps ?? []).map((s) => s.run ?? "").join("\n");
  if (/expo prebuild[^\n]*--platform android/.test(runs) || /expo prebuild(?![^\n]*--platform)/.test(runs)) {
    prepared.add("android");
    if (!/--platform android/.test(runs)) prepared.add("ios");
  }
  if (/expo prebuild[^\n]*--platform ios/.test(runs)) prepared.add("ios");
  if (/verify-libsignal-hashes\.sh --fetch\b/.test(runs)) prepared.add("libsignal");
  const pg = job.services?.postgres;
  if (pg && JSON.stringify(pg.ports ?? []).includes("5432:5432")) prepared.add("postgres");
  return prepared;
}

type Row = { workflow: string; job: string; guarded: string[]; missing: string[] };

function audit(): Row[] {
  const rows: Row[] = [];
  for (const file of readdirSync(workflowDir).filter((f) => /\.ya?ml$/.test(f)).sort()) {
    const wf = parse(readFileSync(path.join(workflowDir, file), "utf8")) as Workflow;
    for (const [jobName, job] of Object.entries(wf.jobs ?? {})) {
      const { files } = testsRunByJob(job);
      const guarded = Object.keys(GUARDED_TEST_INPUTS).filter((f) => files.has(f)).sort();
      if (guarded.length === 0) continue;
      const prepared = preparedInputs(job);
      const missing: string[] = [];
      for (const f of guarded) {
        for (const input of GUARDED_TEST_INPUTS[f]!) {
          if (!prepared.has(input)) missing.push(f + " needs " + input);
        }
      }
      rows.push({ workflow: file, job: jobName, guarded, missing });
    }
  }
  return rows;
}

describe("CI jobs that run ci-env-guard tests prepare their inputs", () => {
  it("knows every test file that uses the guard", () => {
    expect(guardedTestFiles()).toEqual(Object.keys(GUARDED_TEST_INPUTS).sort());
  });

  it("reads the perf suite list", () => {
    expect(PERF_SUITES).toContain("lib/perf/perf-budget.test.ts");
  });

  it("finds the jobs that run guarded tests", () => {
    const jobs = audit().map((r) => r.workflow + ":" + r.job).sort();
    expect(jobs).toEqual([
      "ci.yml:native-integration",
      "perf.yml:perf-gate",
      "security.yml:gdot-security-gate",
    ]);
  });

  it("every such job prepares every input its guarded tests need", () => {
    const problems = audit().flatMap((r) => r.missing.map((m) => r.workflow + ":" + r.job + ": " + m));
    expect(problems).toEqual([]);
  });
});
