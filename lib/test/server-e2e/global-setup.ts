/**
 * vitest globalSetup for *.server-e2e.test.ts: boots a throwaway Postgres (docker, random port)
 * and the real GdotChat API (built dll, Testing env, random JWT key, in-memory attachment
 * storage). Nothing touches the dev DB. Tests that need their own API instance (other
 * environment / tight limits) spawn one with api-process.ts against the same Postgres.
 */
import { execFileSync } from "node:child_process";
import { createPrivateKey, createPublicKey, randomBytes } from "node:crypto";
import type { TestProject } from "vitest/node";

import { API_PROJECT, sleep, startApi, type ApiInstance } from "./api-process";

let api: ApiInstance | null = null;
let containerId: string | null = null;

async function waitFor(what: string, fn: () => Promise<boolean> | boolean, timeoutMs: number) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      if (await fn()) return;
    } catch {
      /* retry */
    }
    await sleep(500);
  }
  throw new Error(`server-e2e: timed out waiting for ${what}`);
}

/** Raw Ed25519 public key (base64) of a 32-byte seed — what the app pins as EXPO_PUBLIC_KT_PUBLIC_KEY. */
export function ed25519PublicKeyBase64(seed: Buffer): string {
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
  const jwk = createPublicKey(createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" })).export({ format: "jwk" });
  return Buffer.from(jwk.x!, "base64url").toString("base64");
}

export default async function setup(project: TestProject) {
  const external = process.env.GDOT_SERVER_E2E_API_URL;
  if (external) {
    project.provide("apiUrl", external.replace(/\/$/, ""));
    project.provide("pgConnectionString", process.env.GDOT_SERVER_E2E_PG ?? "");
    project.provide("ktPublicKeyBase64", process.env.GDOT_SERVER_E2E_KT_PUBLIC_KEY ?? "");
    return async () => undefined;
  }
  // Clean up even if the run is interrupted.
  process.once("SIGINT", () => void teardown().finally(() => process.exit(130)));

  const pgPassword = randomBytes(12).toString("hex");
  containerId = execFileSync(
    "docker",
    [
      "run", "-d", "--rm",
      "-e", "POSTGRES_USER=gdot",
      "-e", `POSTGRES_PASSWORD=${pgPassword}`,
      "-e", "POSTGRES_DB=gdot_server_e2e",
      "-p", "127.0.0.1::5432",
      "--label", "gdot-server-e2e=1",
      "postgres:18-alpine",
    ],
    { encoding: "utf8" },
  ).trim();
  const portLine = execFileSync("docker", ["port", containerId, "5432/tcp"], {
    encoding: "utf8",
  }).trim().split("\n")[0]!;
  const pgPort = Number(portLine.split(":").pop());
  await waitFor(
    "postgres",
    () => {
      execFileSync("docker", ["exec", containerId!, "pg_isready", "-U", "gdot", "-d", "gdot_server_e2e"], {
        stdio: "ignore",
      });
      return true;
    },
    60_000,
  );

  execFileSync("dotnet", ["build", API_PROJECT, "-nologo", "-v", "q"], {
    stdio: ["ignore", "ignore", "inherit"],
  });

  const connectionString = `Host=127.0.0.1;Port=${pgPort};Database=gdot_server_e2e;Username=gdot;Password=${pgPassword}`;
  // Multi-device identity + KT on (Phase 1 steps 4-7: no passwords — every test account is a MIK
  // account that logs in by challenge), a fresh KT signing key per run, and the
  // Testing-only hooks (forkKtLog) — the hooks need Testing AND GDOT_TEST_HOOKS=1.
  const ktSeed = randomBytes(32);
  try {
    api = await startApi({
      environment: "Testing",
      connectionString,
      env: {
        Jwt__SigningKey: randomBytes(32).toString("hex"),
        Kt__SigningKey: ktSeed.toString("base64"),
        GDOT_TEST_HOOKS: "1",
      },
    });
  } catch (e) {
    console.error("[server-e2e] API failed to start.", e);
    await teardown();
    throw e;
  }
  project.provide("apiUrl", api.apiUrl);
  project.provide("pgConnectionString", connectionString);
  project.provide("ktPublicKeyBase64", ed25519PublicKeyBase64(ktSeed));
  return teardown;
}

async function teardown() {
  await api?.stop();
  api = null;
  if (containerId) {
    try {
      execFileSync("docker", ["rm", "-f", containerId], { stdio: "ignore" });
    } catch {
      /* already gone */
    }
    containerId = null;
  }
}

declare module "vitest" {
  export interface ProvidedContext {
    apiUrl: string;
    /** Throwaway Postgres used by the shared API; tests may start more API instances on it. */
    pgConnectionString: string;
    /** KT public key of the shared API (pinned by stacks that enable KT checks). */
    ktPublicKeyBase64: string;
  }
}
