/**
 * vitest globalSetup for *.server-e2e.test.ts: boots a throwaway Postgres
 * (docker, random port) and the real GdotChat API (`dotnet run`, Testing env,
 * random JWT key, in-memory attachment storage). Nothing touches the dev DB.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import net from "node:net";
import path from "node:path";
import type { TestProject } from "vitest/node";

const ROOT = path.resolve(__dirname, "../../..");
const API_DIR = path.join(ROOT, "server/GdotChat.Api");
const API_PROJECT = path.join(API_DIR, "GdotChat.Api.csproj");
const API_DLL = path.join(API_DIR, "bin/Debug/net8.0/GdotChat.Api.dll");

let api: ChildProcess | null = null;
let containerId: string | null = null;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

export default async function setup(project: TestProject) {
  const external = process.env.GDOT_SERVER_E2E_API_URL;
  if (external) {
    project.provide("apiUrl", external.replace(/\/$/, ""));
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
      "postgres:15",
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

  const apiPort = await freePort();
  const big = String(2_147_483_647);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ASPNETCORE_ENVIRONMENT: "Testing",
    DOTNET_ENVIRONMENT: "Testing",
    ASPNETCORE_URLS: `http://127.0.0.1:${apiPort}`,
    ConnectionStrings__Default: `Host=127.0.0.1;Port=${pgPort};Database=gdot_server_e2e;Username=gdot;Password=${pgPassword}`,
    Jwt__SigningKey: randomBytes(32).toString("hex"),
    RateLimits__AuthRegisterPermitLimit: big,
    RateLimits__AuthLoginPermitLimit: big,
    RateLimits__AuthRefreshPermitLimit: big,
    RateLimits__MessagesSendPermitLimit: big,
    RateLimits__UsersSearchPermitLimit: big,
    RateLimits__GroupsCreatePermitLimit: big,
    RateLimits__GroupsMutatePermitLimit: big,
    RateLimits__GroupsSendPermitLimit: big,
    RateLimits__PreKeyFetchCallerPermitLimit: big,
    RateLimits__PreKeyFetchTargetPermitLimit: big,
    RateLimits__SessionResetPermitLimit: big,
    Attachments__CreatePermitLimit: big,
    Attachments__ChunkPermitLimit: big,
  };
  // Run the built dll directly (not `dotnet run`) so killing it really stops the API.
  api = spawn("dotnet", [API_DLL], {
    cwd: API_DIR,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let apiLog = "";
  api.stdout?.on("data", (d) => (apiLog = (apiLog + d).slice(-20_000)));
  api.stderr?.on("data", (d) => (apiLog = (apiLog + d).slice(-20_000)));

  const apiUrl = `http://127.0.0.1:${apiPort}/v1`;
  try {
    await waitFor(
      "API",
      async () => {
        if (api?.exitCode != null) throw new Error("exited");
        const res = await fetch(`${apiUrl}/groups`);
        return res.status === 401;
      },
      120_000,
    );
  } catch (e) {
    console.error("[server-e2e] API failed to start. Tail of log:\n" + apiLog);
    await teardown();
    throw e;
  }
  project.provide("apiUrl", apiUrl);
  return teardown;
}

async function teardown() {
  if (api && api.exitCode == null) {
    api.kill("SIGTERM");
    await sleep(500);
    if (api.exitCode == null) api.kill("SIGKILL");
  }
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
  }
}
