import path from "node:path";
import { describe, expect, it } from "vitest";
import { scanRepoWorkflowStrictness, scanWorkflowStrictness } from "./ci-strictness-guards";

const repoRoot = path.resolve(__dirname, "..", "..");

describe("CI security workflow strictness guard (SEC-62)", () => {
  it("synthetic positive fixture accepts strict security workflows without continue-on-error or weak audit thresholds", () => {
    const strictWf = `
name: Security
jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - name: Audit npm production deps (high+)
        run: npm audit --omit=dev --audit-level=high
      - name: Run Gitleaks
        uses: gitleaks/gitleaks-action@11d5960a326750d5838078e36cf38b85af677262
`;
    expect(scanWorkflowStrictness(".github/workflows/security.yml", strictWf)).toEqual([]);
  });

  it("synthetic positive fixture accepts continue-on-error when followed by a full gating step", () => {
    const gatedWf = `
name: Security
jobs:
  scan:
    runs-on: ubuntu-latest
    steps:
      - name: Run Semgrep
        id: semgrep
        continue-on-error: true
        run: semgrep scan --error
      - name: Fail on Semgrep findings (high and critical)
        if: steps.semgrep.outcome == 'failure'
        run: exit 1
`;
    expect(scanWorkflowStrictness(".github/workflows/security.yml", gatedWf)).toEqual([]);
  });

  it("synthetic negative fixture catches continue-on-error, critical-only npm audit, and || true", () => {
    const weakWf = `
name: Security
jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - name: Audit npm production deps
        id: npm_audit
        continue-on-error: true
        run: |
          node -e '
            if ((v.critical ?? 0) > 0) { process.exit(1); }
            if ((v.high ?? 0) > 0) { console.log("::warning::high"); }
          '
          npm audit --omit=dev --audit-level=high || true
      - name: Fail on critical npm vulnerabilities
        if: steps.npm_audit.outcome == 'failure'
        run: exit 1
      - name: Run Trivy
        continue-on-error: true
        run: trivy fs .
`;
    const kinds = scanWorkflowStrictness(".github/workflows/security.yml", weakWf).map((v) => v.kind);
    expect(kinds).toContain("npm-audit-weak-threshold");
    expect(kinds).toContain("npm-audit-error-swallowed");
    expect(kinds).toContain("security-continue-on-error");
  });

  it("all repository security workflows are strict and SHA-pinning guard exists (catches SEC-62)", () => {
    const violations = scanRepoWorkflowStrictness(repoRoot);
    const formatted = violations.map(
      (v) => "  [" + (v.findingId ?? v.kind) + "] " + v.file + ":" + v.line + " (" + v.kind + (v.stepName ? ' in "' + v.stepName + '"' : "") + ") — Fix: " + v.fixHint,
    );
    expect(
      violations,
      "CI strictness guard violations detected:\n" + formatted.join("\n"),
    ).toEqual([]);
  });
});

