import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");

export function validateSiblingSweepDocs(agentsMd: string, prTemplate: string): string[] {
  const issues: string[] = [];
  if (!/##\s+Sibling-sweep rule/i.test(agentsMd)) issues.push("AGENTS.md is missing the '## Sibling-sweep rule' section.");
  if (!/DispatchRelayedInnerAsync/.test(agentsMd)) issues.push("AGENTS.md sibling-sweep rule must mention DispatchRelayedInnerAsync.");
  if (!/\[ \].*sibling/i.test(agentsMd)) issues.push("AGENTS.md checklist is missing a sibling-sweep checkbox.");
  if (!/\[ \].*sibling-sweep/i.test(prTemplate)) issues.push(".github/pull_request_template.md is missing a sibling-sweep checkbox.");
  if (!/DispatchRelayedInnerAsync/.test(prTemplate)) issues.push(".github/pull_request_template.md sibling-sweep item must mention DispatchRelayedInnerAsync.");
  if (!/S2S/i.test(prTemplate) || !/FederationProxy/i.test(prTemplate)) issues.push(".github/pull_request_template.md sibling-sweep item must mention S2S and FederationProxy.");
  return issues;
}

describe("SEC-86: sibling-sweep rule and PR checklist", () => {
  it("enforces sibling-sweep rule in AGENTS.md and .github/pull_request_template.md", () => {
    const agentsMd = readFileSync(path.join(REPO_ROOT, "AGENTS.md"), "utf8");
    const prTemplate = readFileSync(path.join(REPO_ROOT, ".github", "pull_request_template.md"), "utf8");
    expect(validateSiblingSweepDocs(agentsMd, prTemplate)).toEqual([]);
  });

  it("self-test: rejects missing sibling-sweep sections or checkboxes", () => {
    expect(validateSiblingSweepDocs("# Agents\n", "## Checklist\n").length).toBeGreaterThanOrEqual(4);
    const partial = validateSiblingSweepDocs("## Sibling-sweep rule\nCheck DispatchRelayedInnerAsync.\n- [ ] Check sibling.\n", "- [ ] Sibling-sweep check: incomplete.\n");
    expect(partial.some((i) => i.includes("S2S"))).toBe(true);
    expect(partial.some((i) => i.includes("DispatchRelayedInnerAsync"))).toBe(true);
  });
});
