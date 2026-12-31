// Local (non-Docker) Postgres support for the Detox E2E runner.
// Only databases named gdot_detox_e2e_<pid>_<random> that THIS run created may be dropped.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";

export const LOCAL_DB_PREFIX = "gdot_detox_e2e_";
export const LOCAL_DB_NAME_RE = /^gdot_detox_e2e_[0-9]+_[0-9a-f]{12}$/;
export const LOCAL_PG_HOST = "127.0.0.1";
export const LOCAL_PG_PORT = 5432;

/** Decide which Postgres backend to use. Docker is the default. */
export function resolvePostgresMode(argv, env) {
  let mode = env.GDOT_E2E_POSTGRES || "docker";
  const rest = [];
  for (const a of argv) {
    if (a === "--pg=local" || a === "--pg=docker") mode = a.slice("--pg=".length);
    else if (a.startsWith("--pg=")) throw new Error("[run-e2e] Unknown Postgres mode: " + a + " (use --pg=local or --pg=docker)");
    else rest.push(a);
  }
  if (mode !== "local" && mode !== "docker") {
    throw new Error("[run-e2e] Unknown GDOT_E2E_POSTGRES value: " + mode + " (use local or docker)");
  }
  return { mode, args: rest };
}

export function makeLocalDbName(pid = process.pid, random = randomBytes(6).toString("hex")) {
  const name = LOCAL_DB_PREFIX + String(pid) + "_" + random;
  if (!LOCAL_DB_NAME_RE.test(name)) throw new Error("[run-e2e] Refusing invalid local database name: " + name);
  return name;
}

/** Throws unless name is a well-formed local E2E name that this run created. */
export function assertDroppable(name, createdByThisRun) {
  if (typeof name !== "string" || !LOCAL_DB_NAME_RE.test(name)) {
    throw new Error("[run-e2e] Refusing to drop database with unexpected name: " + String(name));
  }
  if (!createdByThisRun.has(name)) {
    throw new Error("[run-e2e] Refusing to drop database not created by this run: " + name);
  }
  return true;
}

function psql(db, sql) {
  return execFileSync(
    "psql",
    ["-h", LOCAL_PG_HOST, "-p", String(LOCAL_PG_PORT), "-d", db, "-v", "ON_ERROR_STOP=1", "-Atc", sql],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

export function listLocalE2eDatabases() {
  const out = psql("postgres", "select datname from pg_database where datname like 'gdot\\_detox\\_e2e%' order by 1");
  return out ? out.split("\n") : [];
}

export function createLocalDatabase(createdByThisRun) {
  const name = makeLocalDbName();
  const exists = psql("postgres", "select 1 from pg_database where datname = '" + name + "'");
  if (exists === "1") throw new Error("[run-e2e] Database already exists, not touching it: " + name);
  // Record before creating so a crash right after CREATE still cleans it up.
  createdByThisRun.add(name);
  psql("postgres", 'CREATE DATABASE "' + name + '"');
  return name;
}

export function dropLocalDatabase(name, createdByThisRun) {
  assertDroppable(name, createdByThisRun);
  psql("postgres", 'DROP DATABASE IF EXISTS "' + name + '" WITH (FORCE)');
  createdByThisRun.delete(name);
}

/** Synchronous; safe to call from process "exit". Drops only this run's databases. */
export function dropAllCreatedLocalDatabases(createdByThisRun) {
  for (const name of [...createdByThisRun]) {
    try {
      dropLocalDatabase(name, createdByThisRun);
    } catch (e) {
      console.error("[run-e2e] Could not drop local database " + name + ": " + (e && e.message));
    }
  }
}

export function localConnectionString(name) {
  if (!LOCAL_DB_NAME_RE.test(name)) throw new Error("[run-e2e] Refusing unexpected local database name: " + name);
  // Homebrew/local Postgres uses the OS user with trust/peer auth over TCP loopback.
  return "Host=" + LOCAL_PG_HOST + ";Port=" + LOCAL_PG_PORT + ";Database=" + name;
}
