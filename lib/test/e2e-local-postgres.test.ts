import { describe, expect, it } from "vitest";

import {
  canConnectLocalPostgres,
  requireLocalPostgresOrSkipLocally,
} from "@/lib/test/ci-env-guard";
import { spawnSync } from "node:child_process";
import path from "node:path";
import {
  assertDroppable,
  createLocalDatabase,
  dropAllCreatedLocalDatabases,
  dropLocalDatabase,
  listLocalE2eDatabases,
  localConnectionString,
  makeLocalDbName,
  resolvePostgresMode,
  LOCAL_DB_NAME_RE,
} from "../../e2e/harness/local-postgres.mjs";

describe("local Postgres mode switch", () => {
  it("defaults to docker", () => {
    expect(resolvePostgresMode(["e2e/29.e2e.cjs"], {})).toEqual({ mode: "docker", args: ["e2e/29.e2e.cjs"] });
  });
  it("accepts --pg=local and strips it from detox args", () => {
    expect(resolvePostgresMode(["--pg=local", "e2e/29.e2e.cjs"], {})).toEqual({ mode: "local", args: ["e2e/29.e2e.cjs"] });
  });
  it("accepts GDOT_E2E_POSTGRES=local", () => {
    expect(resolvePostgresMode([], { GDOT_E2E_POSTGRES: "local" }).mode).toBe("local");
  });
  it("lets --pg=docker override the env var", () => {
    expect(resolvePostgresMode(["--pg=docker"], { GDOT_E2E_POSTGRES: "local" }).mode).toBe("docker");
  });
  it("rejects unknown modes", () => {
    expect(() => resolvePostgresMode(["--pg=remote"], {})).toThrow(/Unknown Postgres mode/);
    expect(() => resolvePostgresMode([], { GDOT_E2E_POSTGRES: "remote" })).toThrow(/Unknown GDOT_E2E_POSTGRES/);
  });
});

describe("local database name generator", () => {
  it("builds gdot_detox_e2e_<pid>_<12 hex>", () => {
    const name = makeLocalDbName(4242, "abcdef012345");
    expect(name).toBe("gdot_detox_e2e_4242_abcdef012345");
    expect(LOCAL_DB_NAME_RE.test(name)).toBe(true);
  });
  it("generates unique names", () => {
    const names = new Set(Array.from({ length: 50 }, () => makeLocalDbName()));
    expect(names.size).toBe(50);
    for (const n of names) expect(LOCAL_DB_NAME_RE.test(n)).toBe(true);
  });
  it("refuses to build a name with an unsafe random part", () => {
    expect(() => makeLocalDbName(1, '"; drop')).toThrow(/Refusing/);
  });
});

describe("drop guard", () => {
  const mine = "gdot_detox_e2e_111_aaaaaaaaaaaa";
  it("allows a well-formed name created by this run", () => {
    expect(assertDroppable(mine, new Set([mine]))).toBe(true);
  });
  it.each([
    "postgres",
    "rodin_catalog",
    "template0",
    "template1",
    "gdot_detox_e2e",
    "gdot_detox_e2e_111",
    "gdot_detox_e2e_111_AAAAAAAAAAAA",
    'gdot_detox_e2e_111_aaaaaaaaaaaa"; DROP DATABASE rodin_catalog; --',
    "xgdot_detox_e2e_111_aaaaaaaaaaaa",
    "",
  ])("refuses %j even if it is in the created set", (name) => {
    expect(() => assertDroppable(name, new Set([name]))).toThrow(/Refusing to drop/);
  });
  it("refuses a well-formed name this run did not create", () => {
    expect(() => assertDroppable("gdot_detox_e2e_222_bbbbbbbbbbbb", new Set([mine]))).toThrow(/not created by this run/);
  });
  it("refuses to build a connection string for a foreign name", () => {
    expect(() => localConnectionString("rodin_catalog")).toThrow(/Refusing/);
    expect(localConnectionString(mine)).toBe("Host=127.0.0.1;Port=5432;Database=" + mine);
  });
});

// Evaluated once at load: locally without Postgres the two tests below are skipped;
// on CI a missing Postgres fails the file with a clear message.
const hasLocalPostgres = requireLocalPostgresOrSkipLocally(canConnectLocalPostgres());

describe("runner local Postgres create/drop (no emulator)", () => {
  it.skipIf(!hasLocalPostgres)("creates a database through the runner self-test and leaves none of its own behind", () => {
    const before = listLocalE2eDatabases();
    const runner = path.resolve(__dirname, "../../e2e/harness/run-e2e.mjs");
    const res = spawnSync(process.execPath, [runner, "--pg=local", "--pg-local-selftest"], {
      encoding: "utf8",
      timeout: 60_000,
    });
    const out = res.stdout + res.stderr;
    expect(res.status, out).toBe(0);
    const m = out.match(/selftest created (gdot_detox_e2e_\d+_[0-9a-f]{12})/);
    expect(m, out).toBeTruthy();
    expect(out).toContain("selftest dropped " + m![1]);
    expect(listLocalE2eDatabases()).toEqual(before);
  });

  it.skipIf(!hasLocalPostgres)("drops only databases this run created", () => {
    const before = listLocalE2eDatabases();
    const created = new Set<string>();
    const name = createLocalDatabase(created);
    try {
      expect(listLocalE2eDatabases()).toContain(name);
      expect(() => dropLocalDatabase("rodin_catalog", created)).toThrow(/Refusing/);
      const foreign = new Set<string>();
      expect(() => dropLocalDatabase(name, foreign)).toThrow(/not created by this run/);
      expect(listLocalE2eDatabases()).toContain(name);
    } finally {
      dropAllCreatedLocalDatabases(created);
    }
    expect(listLocalE2eDatabases()).not.toContain(name);
    expect(listLocalE2eDatabases()).toEqual(before);
  });
});
