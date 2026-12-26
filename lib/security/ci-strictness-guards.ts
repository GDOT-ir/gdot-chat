import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";

export type CiStrictnessViolationKind =
  | "security-continue-on-error"
  | "npm-audit-weak-threshold"
  | "npm-audit-error-swallowed"
  | "missing-sha-pin-guard";

export interface CiStrictnessViolation {
  file: string;
  line: number;
  kind: CiStrictnessViolationKind;
  stepName?: string;
  findingId?: string;
  fixHint: string;
}

interface WorkflowStep {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  "continue-on-error"?: boolean | string;
}

interface WorkflowJob {
  name?: string;
  steps?: WorkflowStep[];
}

interface WorkflowDoc {
  name?: string;
  jobs?: Record<string, WorkflowJob>;
}

const SECURITY_FILE_RE = /(?:security|codeql)/i;
const SECURITY_STEP_RE = /(?:codeql|gitleaks|semgrep|trivy|npm\s+audit|vulnerable|nuget\s+audit|security)/i;

function findLine(rawLines: string[], pattern: RegExp, fromLine = 0): number {
  for (let i = fromLine; i < rawLines.length; i++) {
    if (pattern.test(rawLines[i]!)) return i + 1;
  }
  return Math.max(1, fromLine + 1);
}

export function scanWorkflowStrictness(file: string, raw: string): CiStrictnessViolation[] {
  const doc = (parse(raw) ?? {}) as WorkflowDoc;
  const rawLines = raw.split("\n");
  const isSecurityWorkflow = SECURITY_FILE_RE.test(path.basename(file));
  const violations: CiStrictnessViolation[] = [];

  for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
    const steps = job.steps ?? [];
    const isSecurityJob = isSecurityWorkflow || SECURITY_STEP_RE.test(jobId) || SECURITY_STEP_RE.test(job.name ?? "");

    for (let idx = 0; idx < steps.length; idx++) {
      const step = steps[idx]!;
      const label = step.name ?? step.id ?? step.uses ?? "unnamed-step";
      const run = typeof step.run === "string" ? step.run : "";
      const isSecurityStep =
        isSecurityJob ||
        SECURITY_STEP_RE.test(label) ||
        SECURITY_STEP_RE.test(step.uses ?? "") ||
        SECURITY_STEP_RE.test(run);

      if (!isSecurityStep) continue;

      const stepLine = step.name
        ? findLine(rawLines, new RegExp(step.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
        : 1;

      const isNpmAuditStep = /npm\s+audit/i.test(run);

      // 1) Check npm audit threshold: must fail on HIGH (not only critical) and never swallow exit codes with "|| true".
      if (isNpmAuditStep) {
        const checksCritical = /\bcritical\b/.test(run) && /process\.exit\s*\(\s*1\s*\)/.test(run);
        const warnsOnlyOnHigh = /if\s*\([^)]*\.high\b[\s\S]{0,160}::warning::/.test(run) &&
          !/if\s*\([^)]*\.high\b[\s\S]{0,160}process\.exit\s*\(\s*1\s*\)/.test(run);
        const weakAuditLevel = /--audit-level=(?:none|low|moderate|critical)\b/.test(run);

        if ((checksCritical && warnsOnlyOnHigh) || weakAuditLevel) {
          const line = findLine(rawLines, /\.high|audit-level=/, Math.max(0, stepLine - 1));
          violations.push({
            file,
            line,
            kind: "npm-audit-weak-threshold",
            stepName: label,
            findingId: file.endsWith("security.yml") ? "SEC-62" : undefined,
            fixHint: "Fail the npm audit step when high or critical vulnerabilities are present (exit 1 on (v.high ?? 0) > 0 || (v.critical ?? 0) > 0).",
          });
        }

        if (/npm\s+audit[^\n]*\|\|\s*true\b/.test(run)) {
          const line = findLine(rawLines, /npm\s+audit[^\n]*\|\|\s*true/, Math.max(0, stepLine - 1));
          violations.push({
            file,
            line,
            kind: "npm-audit-error-swallowed",
            stepName: label,
            findingId: file.endsWith("security.yml") ? "SEC-62" : undefined,
            fixHint: "Remove '|| true' from the npm audit command so non-zero exit codes fail the job.",
          });
        }
      }

      // 2) continue-on-error: true on a security step is only acceptable if followed by an explicit gating step
      //    checking steps.<id>.outcome == 'failure' that is NOT weakened to critical-only.
      if (step["continue-on-error"] === true) {
        const stepId = step.id;
        const gate = stepId
          ? steps.slice(idx + 1).find(
              (s) =>
                typeof s.if === "string" &&
                s.if.includes("steps." + stepId + ".outcome == 'failure'") &&
                typeof s.run === "string" &&
                /exit\s+1/.test(s.run),
            )
          : undefined;
        const gateIsCriticalOnly = gate ? /\bcritical\b/i.test(gate.name ?? "") && !/\bhigh\b/i.test(gate.name ?? "") : false;

        if (!gate || gateIsCriticalOnly) {
          const line = findLine(rawLines, /continue-on-error:\s*true/, Math.max(0, stepLine - 1));
          violations.push({
            file,
            line,
            kind: "security-continue-on-error",
            stepName: label,
            findingId: file.endsWith("security.yml") ? "SEC-62" : undefined,
            fixHint: gateIsCriticalOnly
              ? "Remove continue-on-error: true (or widen the gating step to fail on high + critical advisories, not critical-only)."
              : "Remove continue-on-error: true on this security step or add an explicit failing gate step referencing steps.<id>.outcome == 'failure'.",
          });
        }
      }
    }
  }

  return violations;
}

export function scanRepoWorkflowStrictness(repoRoot: string): CiStrictnessViolation[] {
  const wfDir = path.join(repoRoot, ".github", "workflows");
  const out: CiStrictnessViolation[] = [];
  if (existsSync(wfDir)) {
    const files = readdirSync(wfDir).filter((f) => /\.ya?ml$/.test(f)).sort();
    for (const f of files) {
      const rel = ".github/workflows/" + f;
      out.push(...scanWorkflowStrictness(rel, readFileSync(path.join(wfDir, f), "utf8")));
    }
  }

  // Confirm SHA-pinning guard (SEC-28) remains present.
  const shaGuardPath = path.join(repoRoot, "lib/deploy/github-workflows-hardening.test.ts");
  if (!existsSync(shaGuardPath) || !readFileSync(shaGuardPath, "utf8").includes("@[0-9a-f]{40}")) {
    out.push({
      file: "lib/deploy/github-workflows-hardening.test.ts",
      line: 1,
      kind: "missing-sha-pin-guard",
      fixHint: "Restore the 40-char commit SHA-pinning check in lib/deploy/github-workflows-hardening.test.ts (SEC-28).",
    });
  }

  return out;
}

