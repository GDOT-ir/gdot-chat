import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  ENV_DEPENDENT_UNIT_TESTS,
  PERF_WORKFLOW_UNIT_TESTS,
  resolveVitestSuite,
  vitestSuiteFilters,
} from "./vitest-suites";

const ROOT = path.resolve(__dirname, "../..");
const INCLUDE = ["lib/**/*.test.ts"];
const EXCLUDE = ["**/node_modules/**", "**/*.server-e2e.test.ts"];

describe("vitest suite split", () => {
  it("lists only files that exist, with no duplicates", () => {
    const all = [...ENV_DEPENDENT_UNIT_TESTS, ...PERF_WORKFLOW_UNIT_TESTS];
    expect(new Set(all).size).toBe(all.length);
    for (const f of all) expect(existsSync(path.join(ROOT, f)), f).toBe(true);
  });

  it("unset or 'all' runs every unit test", () => {
    expect(resolveVitestSuite(undefined)).toBe("all");
    expect(vitestSuiteFilters(undefined, INCLUDE, EXCLUDE)).toEqual({ include: INCLUDE, exclude: EXCLUDE });
    expect(vitestSuiteFilters("all", INCLUDE, EXCLUDE)).toEqual({ include: INCLUDE, exclude: EXCLUDE });
  });

  it("client suite excludes the env-dependent tests and perf-budget", () => {
    const f = vitestSuiteFilters("client", INCLUDE, EXCLUDE);
    expect(f.include).toEqual(INCLUDE);
    for (const t of [...ENV_DEPENDENT_UNIT_TESTS, ...PERF_WORKFLOW_UNIT_TESTS]) expect(f.exclude).toContain(t);
  });

  it("native suite runs exactly the env-dependent tests", () => {
    const f = vitestSuiteFilters("native", INCLUDE, EXCLUDE);
    expect(f.include).toEqual([...ENV_DEPENDENT_UNIT_TESTS]);
    expect(f.include).not.toContain("lib/perf/perf-budget.test.ts");
  });

  it("client and native suites do not overlap, and together with perf-budget cover every moved test", () => {
    const client = vitestSuiteFilters("client", INCLUDE, EXCLUDE).exclude;
    const native = vitestSuiteFilters("native", INCLUDE, EXCLUDE).include;
    for (const t of native) expect(client).toContain(t);
    for (const t of PERF_WORKFLOW_UNIT_TESTS) {
      expect(client).toContain(t);
      expect(native).not.toContain(t);
    }
  });

  it("rejects an unknown suite name instead of silently running everything", () => {
    expect(() => resolveVitestSuite("nativ")).toThrow(/Unknown GDOT_VITEST_SUITE/);
  });
});
