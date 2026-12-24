/**
 * SEC-28: GitHub Actions supply-chain hardening.
 * Every external action in .github/workflows must be pinned to an immutable full 40-character
 * commit SHA (tags and branches can be moved), every workflow must declare explicit top-level
 * `permissions:` so GITHUB_TOKEN never falls back to broad repository defaults, and Dependabot
 * must keep the pinned SHAs updated. Reads committed files only.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = path.resolve(__dirname, "../..");
const workflowsDir = path.join(root, ".github", "workflows");

type Step = { uses?: string; steps?: Step[] };
type Job = { uses?: string; steps?: Step[] };
type Workflow = { permissions?: unknown; jobs?: Record<string, Job> };

const workflowFiles = readdirSync(workflowsDir)
  .filter((f) => /\.ya?ml$/.test(f))
  .sort();

function loadWorkflow(file: string): { raw: string; wf: Workflow } {
  const raw = readFileSync(path.join(workflowsDir, file), "utf8");
  return { raw, wf: parse(raw) as Workflow };
}

/** Every `uses:` value in a workflow: job-level reusable workflow calls and all step-level actions. */
function collectUses(wf: Workflow): string[] {
  const out: string[] = [];
  for (const job of Object.values(wf.jobs ?? {})) {
    if (typeof job.uses === "string") out.push(job.uses);
    for (const step of job.steps ?? []) {
      if (typeof step.uses === "string") out.push(step.uses);
    }
  }
  return out;
}

/** Raw `uses:` lines (keeps trailing `# vX` comments, which the YAML parser strips). */
function rawUsesLines(raw: string): string[] {
  return raw
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^(?:-\s+)?uses:/.test(l));
}

const isLocal = (uses: string) => uses.startsWith("./");
const PINNED = /@[0-9a-f]{40}$/;
const PINNED_RAW_LINE = /^(?:-\s+)?uses:\s*\S+@[0-9a-f]{40}(?:\s+#.*)?$/;

describe("SEC-28: GitHub Actions workflows are supply-chain hardened", () => {
  it("finds the workflow files", () => {
    expect(workflowFiles.length).toBeGreaterThan(0);
    expect(workflowFiles).toContain("ios.yml");
  });

  describe.each(workflowFiles)(".github/workflows/%s", (file) => {
    const { raw, wf } = loadWorkflow(file);

    it("parses as YAML with jobs", () => {
      expect(wf).toBeTypeOf("object");
      expect(wf.jobs).toBeTypeOf("object");
    });

    it("pins every external action or reusable workflow to a full 40-character commit SHA", () => {
      const external = collectUses(wf).filter((u) => !isLocal(u));
      for (const uses of external) {
        expect(uses, `${file}: ${uses}`).toMatch(PINNED);
      }
      // Also check the raw text so a `uses:` the parser walk might miss is still covered.
      for (const line of rawUsesLines(raw)) {
        const value = line.replace(/^(?:-\s+)?uses:\s*/, "");
        if (isLocal(value)) continue;
        expect(line, `${file}: ${line}`).toMatch(PINNED_RAW_LINE);
      }
    });

    it("declares an explicit top-level permissions block", () => {
      expect(raw.split("\n").some((l) => /^permissions:/.test(l)), `${file} top-level permissions`).toBe(true);
      expect(wf.permissions, `${file} top-level permissions`).toBeDefined();
      expect(wf.permissions).not.toBeNull();
    });
  });

  it("ios.yml restricts the default GITHUB_TOKEN to contents: read", () => {
    const { wf } = loadWorkflow("ios.yml");
    expect(wf.permissions).toEqual({ contents: "read" });
  });

  it(".github/dependabot.yml configures weekly github-actions updates", () => {
    const dependabotPath = path.join(root, ".github", "dependabot.yml");
    expect(existsSync(dependabotPath)).toBe(true);
    const cfg = parse(readFileSync(dependabotPath, "utf8")) as {
      version?: number;
      updates?: { "package-ecosystem"?: string; directory?: string; schedule?: { interval?: string } }[];
    };
    expect(cfg.version).toBe(2);
    const actions = (cfg.updates ?? []).filter((u) => u["package-ecosystem"] === "github-actions");
    expect(actions.length).toBeGreaterThan(0);
    expect(actions[0]!.directory).toBe("/");
    expect(actions[0]!.schedule?.interval).toBeDefined();
  });
});
