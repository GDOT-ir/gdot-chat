// Splits the unit tests (vitest) between CI jobs without losing any test.
//
// GDOT_VITEST_SUITE=client  -> "Client checks" job: every unit test EXCEPT the ones that need
//                              generated native projects, libsignal artifacts or a local Postgres.
// GDOT_VITEST_SUITE=native  -> "Native & integration unit tests" job: ONLY those env-dependent tests.
// unset                     -> everything (local "npm test").
//
// lib/perf/perf-budget.test.ts needs the generated android/ project too. It is excluded from
// "Client checks" and runs in the Performance workflow, through "npm run perf:check", after
// that workflow prebuilds android/. It is not part of the native suite.

export const VITEST_SUITES = ["client", "native"] as const;
export type VitestSuite = (typeof VITEST_SUITES)[number];

/** Tests that read generated android/ or ios/ output, libsignal artifacts, or local Postgres. */
export const ENV_DEPENDENT_UNIT_TESTS: readonly string[] = Object.freeze([
  "lib/db/messages-fts-029.sqlite.test.ts",
  "lib/intranet/android-manifest-sec29.test.ts",
  "lib/intranet/build-scripts.test.ts",
  "lib/intranet/outbound-audit.test.ts",
  "lib/intranet/with-gdot-intranet.test.ts",
  "lib/push/battery-exemption-sec29.test.ts",
  "lib/test/app-identity.test.ts",
  "lib/test/e2e-local-postgres.test.ts",
  "lib/test/release-hardening.test.ts",
]);

/** Needs the generated android/ project; runs only in the Performance workflow on CI. */
export const PERF_WORKFLOW_UNIT_TESTS: readonly string[] = Object.freeze([
  "lib/perf/perf-budget.test.ts",
]);

export function resolveVitestSuite(value: string | undefined): VitestSuite | "all" {
  if (value === undefined || value === "" || value === "all") return "all";
  if ((VITEST_SUITES as readonly string[]).includes(value)) return value as VitestSuite;
  throw new Error(
    "Unknown GDOT_VITEST_SUITE=" + value + " (use " + VITEST_SUITES.join(", ") + ", or leave it unset)",
  );
}

export function vitestSuiteFilters(
  value: string | undefined,
  baseInclude: readonly string[],
  baseExclude: readonly string[],
): { include: string[]; exclude: string[] } {
  const suite = resolveVitestSuite(value);
  if (suite === "native") {
    return { include: [...ENV_DEPENDENT_UNIT_TESTS], exclude: [...baseExclude] };
  }
  if (suite === "client") {
    return {
      include: [...baseInclude],
      exclude: [...baseExclude, ...ENV_DEPENDENT_UNIT_TESTS, ...PERF_WORKFLOW_UNIT_TESTS],
    };
  }
  return { include: [...baseInclude], exclude: [...baseExclude] };
}
