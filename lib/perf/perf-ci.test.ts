import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { parseArgs, VITEST_PERF_SUITES } from "@/scripts/perf-check.mjs";

const repoRoot = path.resolve(__dirname, "..", "..");

type Step = { name?: string; uses?: string; run?: string };
type Job = { "runs-on"?: string; permissions?: Record<string, string>; steps: Step[] };
type Workflow = {
  on?: Record<string, unknown>;
  concurrency?: { group?: string; "cancel-in-progress"?: unknown };
  permissions?: Record<string, string>;
  jobs: Record<string, Job>;
};

describe(".github/workflows/perf.yml", () => {
  const raw = readFileSync(path.join(repoRoot, ".github", "workflows", "perf.yml"), "utf8");
  const wf = parse(raw) as Workflow;

  it("runs on push to main, pull_request, weekly schedule, and workflow_dispatch without pull_request_target", () => {
    expect(wf.on).toHaveProperty("push");
    expect((wf.on!.push as { branches: string[] }).branches).toEqual(["main"]);
    expect(wf.on).toHaveProperty("pull_request");
    expect(wf.on).toHaveProperty("schedule");
    expect(wf.on).toHaveProperty("workflow_dispatch");
    expect(wf.on).not.toHaveProperty("pull_request_target");
  });

  it("uses least-privilege read-only permissions, concurrency cancellation, and SHA-pinned actions", () => {
    expect(wf.permissions).toEqual({ contents: "read" });
    expect(wf.concurrency?.["cancel-in-progress"]).toBe("${{ github.ref != 'refs/heads/main' }}");
    for (const job of Object.values(wf.jobs)) {
      expect(job["runs-on"]).toBe("ubuntu-latest");
      expect(job.permissions).toEqual({ contents: "read" });
      for (const step of job.steps) {
        if (step.uses) expect(step.uses).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
      }
    }
  });

  it("runs npm run perf:check and mirrors perf-check.mjs suites", () => {
    const job = wf.jobs["perf-gate"]!;
    const runs = job.steps.map((s) => s.run ?? "").join("\n");
    expect(runs).toContain("npm run perf:check");
    expect(VITEST_PERF_SUITES).toContain("lib/perf/sqlite-query-plans.test.ts");
    expect(VITEST_PERF_SUITES).toContain("lib/perf/flatlist-ban.test.ts");
    expect(VITEST_PERF_SUITES).toContain("lib/perf/perf-budget.test.ts");
    expect(parseArgs(["--skip-dotnet", "--json"])).toMatchObject({
      skipDotnet: true,
      skipVitest: false,
      skipBundle: false,
      json: true,
    });
  });
});
