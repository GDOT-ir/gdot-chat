/**
 * SEC-09 (E2E with the real docker compose CLI): the compose file refuses to start without each
 * secret and accepts freshly generated ones. Runs on a copy in a new temp folder with an explicit
 * environment, so no real server/.env is read. Skipped when docker compose is not installed.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../..");
const hasCompose = (() => {
  try {
    execFileSync("docker", ["compose", "version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const dir = mkdtempSync(path.join(tmpdir(), "gdot-compose-"));
copyFileSync(path.join(root, "server/docker-compose.yml"), path.join(dir, "docker-compose.yml"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const secret = () => Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");
const REQUIRED = ["POSTGRES_PASSWORD", "MINIO_ROOT_USER", "MINIO_ROOT_PASSWORD"] as const;

function config(env: Record<string, string>) {
  const base: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? dir };
  if (process.env.DOCKER_HOST) base.DOCKER_HOST = process.env.DOCKER_HOST;
  return spawnSync("docker", ["compose", "--project-directory", dir, "config", "--format", "json"], {
    cwd: dir,
    env: { ...base, ...env } as unknown as NodeJS.ProcessEnv,
    encoding: "utf8",
  });
}

describe.skipIf(!hasCompose)("SEC-09: docker compose with and without secrets", () => {
  it("starts from generated secrets and passes them through unchanged", () => {
    const env = Object.fromEntries(REQUIRED.map((k) => [k, secret()]));
    const r = config(env);
    expect(r.status).toBe(0);
    const cfg = JSON.parse(r.stdout) as { services: Record<string, { environment: Record<string, string> }> };
    expect(cfg.services.postgres!.environment.POSTGRES_PASSWORD).toBe(env.POSTGRES_PASSWORD);
    expect(cfg.services.minio!.environment.MINIO_ROOT_USER).toBe(env.MINIO_ROOT_USER);
    expect(cfg.services.minio!.environment.MINIO_ROOT_PASSWORD).toBe(env.MINIO_ROOT_PASSWORD);
  });

  it.each(REQUIRED)("fails with a clear message when %s is missing or empty", (key) => {
    const env = Object.fromEntries(REQUIRED.map((k) => [k, secret()]));
    delete env[key];
    const missing = config(env);
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain(key);
    expect(missing.stderr).toContain("server/.env.example");
    const empty = config({ ...env, [key]: "" });
    expect(empty.status).not.toBe(0);
  });
});
