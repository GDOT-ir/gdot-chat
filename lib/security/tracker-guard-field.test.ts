import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const REGISTRY_PATH = path.join(REPO_ROOT, "docs", "tracker", "guard-registry.json");

export interface GuardRegistryEntry {
  id: string;
  status: string;
  guard?: string;
}

export interface GuardRegistry {
  schemaVersion: number;
  items: GuardRegistryEntry[];
}

const VALID_ID_RE = /^(SEC|PERF)-\d+$/;

export function validateGuardRegistry(
  registry: GuardRegistry,
  fileExists: (repoRelativePath: string) => boolean,
): string[] {
  const issues: string[] = [];
  if (registry.schemaVersion !== 1) {
    issues.push(`Unsupported schemaVersion: ${String(registry.schemaVersion)} (expected 1)`);
  }
  if (!Array.isArray(registry.items) || registry.items.length === 0) {
    issues.push("items must be a non-empty array");
    return issues;
  }

  const seen = new Set<string>();
  for (const item of registry.items) {
    if (!item || typeof item.id !== "string" || !VALID_ID_RE.test(item.id)) {
      issues.push(`Invalid item id: ${String(item?.id)}`);
      continue;
    }
    if (seen.has(item.id)) {
      issues.push(`Duplicate item id: ${item.id}`);
    }
    seen.add(item.id);

    const status = typeof item.status === "string" ? item.status.trim() : "";
    if (!status) {
      issues.push(`${item.id}: missing status`);
      continue;
    }

    const guard = typeof item.guard === "string" ? item.guard.trim() : "";
    const isDone = status === "Done";

    if (!guard) {
      if (isDone) {
        issues.push(`${item.id}: Done item is missing required guard field`);
      } else {
        issues.push(`${item.id}: missing guard field (use 'guard: <file>', 'none: <reason>', 'planned', or 'n/a')`);
      }
      continue;
    }

    if (guard === "n/a") continue;

    if (guard === "planned") {
      if (isDone) {
        issues.push(`${item.id}: Done item cannot leave guard as 'planned'`);
      }
      continue;
    }

    if (guard.startsWith("none:")) {
      const reason = guard.slice("none:".length).trim();
      if (reason.length < 5) {
        issues.push(`${item.id}: 'none:' guard must explain why (at least 5 chars)`);
      }
      continue;
    }

    if (guard.startsWith("guard:")) {
      const rawPaths = guard.slice("guard:".length).split(",").map((p) => p.trim()).filter(Boolean);
      if (rawPaths.length === 0) {
        issues.push(`${item.id}: 'guard:' must specify at least one repo-relative test file path`);
        continue;
      }
      for (const rel of rawPaths) {
        if (rel.startsWith("/") || rel.includes("..")) {
          issues.push(`${item.id}: guard path must be repo-relative without '..': ${rel}`);
          continue;
        }
        if (!fileExists(rel)) {
          issues.push(`${item.id}: guard file does not exist in repo: ${rel}`);
        }
      }
      continue;
    }

    issues.push(`${item.id}: invalid guard value '${guard}' (expected 'guard: <file>', 'none: <reason>', 'planned', or 'n/a')`);
  }

  return issues;
}

describe("tracker guard registry (docs/tracker/guard-registry.json)", () => {
  it("validates every SEC-* and PERF-* entry and confirms all referenced guard files exist", () => {
    expect(existsSync(REGISTRY_PATH)).toBe(true);
    const registry = JSON.parse(readFileSync(REGISTRY_PATH, "utf8")) as GuardRegistry;
    const issues = validateGuardRegistry(registry, (rel) => existsSync(path.join(REPO_ROOT, rel)));
    expect(issues).toEqual([]);
  });

  it("positive synthetic fixture accepts valid guard, none, planned (non-Done), and n/a entries", () => {
    const fixture: GuardRegistry = {
      schemaVersion: 1,
      items: [
        { id: "SEC-100", status: "Done", guard: "guard: lib/security/a.test.ts, lib/security/b.test.ts" },
        { id: "SEC-101", status: "Done", guard: "none: one-time historical rotation outside repo" },
        { id: "PERF-100", status: "Done", guard: "n/a" },
        { id: "PERF-101", status: "Open", guard: "planned" },
      ],
    };
    const existing = new Set(["lib/security/a.test.ts", "lib/security/b.test.ts"]);
    expect(validateGuardRegistry(fixture, (p) => existing.has(p))).toEqual([]);
  });

  it("negative synthetic fixture catches missing guard, planned on Done, missing file, bad reason, duplicate id, and bad prefix", () => {
    const fixture: GuardRegistry = {
      schemaVersion: 1,
      items: [
        { id: "SEC-200", status: "Done" },
        { id: "SEC-201", status: "Done", guard: "planned" },
        { id: "SEC-202", status: "Done", guard: "guard: lib/security/does-not-exist.test.ts" },
        { id: "SEC-203", status: "Done", guard: "none: no" },
        { id: "SEC-204", status: "Open", guard: "maybe" },
        { id: "SEC-204", status: "Done", guard: "n/a" },
      ],
    };
    const issues = validateGuardRegistry(fixture, () => false);
    expect(issues.some((i) => i.includes("SEC-200") && i.includes("missing required guard"))).toBe(true);
    expect(issues.some((i) => i.includes("SEC-201") && i.includes("cannot leave guard as 'planned'"))).toBe(true);
    expect(issues.some((i) => i.includes("SEC-202") && i.includes("does not exist"))).toBe(true);
    expect(issues.some((i) => i.includes("SEC-203") && i.includes("at least 5 chars"))).toBe(true);
    expect(issues.some((i) => i.includes("SEC-204") && i.includes("invalid guard value"))).toBe(true);
    expect(issues.some((i) => i.includes("Duplicate item id: SEC-204"))).toBe(true);
  });
});
