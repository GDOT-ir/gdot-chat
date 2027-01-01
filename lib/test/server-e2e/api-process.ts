/**
 * Spawns the real GdotChat API dll (already built by global-setup) with an explicit environment.
 * Used by global-setup for the shared Testing API and by tests that need their own instance
 * (tight rate limits, Development/Staging startup rules). Every instance gets a random port.
 */
import { spawn, type ChildProcess } from "node:child_process";
import net from "node:net";
import path from "node:path";

export const ROOT = path.resolve(__dirname, "../../..");
export const API_DIR = path.join(ROOT, "server/GdotChat.Api");
export const API_PROJECT = path.join(API_DIR, "GdotChat.Api.csproj");
export const API_DLL = path.join(API_DIR, "bin/Debug/net11.0/GdotChat.Api.dll");

export const UNLIMITED = String(2_147_483_647);

/** Every limit wide open; callers override the ones under test. */
export const unlimitedRateLimitEnv: Record<string, string> = {
  RateLimits__AuthRegisterPermitLimit: UNLIMITED,
  RateLimits__AuthLoginPermitLimit: UNLIMITED,
  RateLimits__AuthRefreshPermitLimit: UNLIMITED,
  RateLimits__MessagesSendPermitLimit: UNLIMITED,
  RateLimits__UsersSearchPermitLimit: UNLIMITED,
  RateLimits__GroupsCreatePermitLimit: UNLIMITED,
  RateLimits__GroupsMutatePermitLimit: UNLIMITED,
  RateLimits__GroupsSendPermitLimit: UNLIMITED,
  RateLimits__LinkCreatePermitLimit: UNLIMITED,
  RateLimits__LinkPollPermitLimit: UNLIMITED,
  RateLimits__UsernameCheckPermitLimit: UNLIMITED,
  RateLimits__PreKeyFetchCallerPermitLimit: UNLIMITED,
  RateLimits__PreKeyFetchTargetPermitLimit: UNLIMITED,
  RateLimits__SessionResetPermitLimit: UNLIMITED,
  Attachments__CreatePermitLimit: UNLIMITED,
  Attachments__ChunkPermitLimit: UNLIMITED,
  RateLimits__FederationLookupPermitLimit: UNLIMITED,
  RateLimits__FederationSendPermitLimit: UNLIMITED,
  RateLimits__FederationMediaPermitLimit: UNLIMITED,
  RateLimits__KtPublicPermitLimit: UNLIMITED,
  RateLimits__KtWitnessPermitLimit: UNLIMITED,
  RateLimits__UpdatesManifestPermitLimit: UNLIMITED,
  RateLimits__UpdatesApkPermitLimit: UNLIMITED,
  RateLimits__PushTokenPermitLimit: UNLIMITED,
  RateLimits__PushProbePermitLimit: UNLIMITED,
  // pumpAll() in server-e2e (e.g. history-transfer drive loop) calls GET /v1/messages/pending
  // hundreds of times per second; all other SEC-42/SEC-48 limits and GlobalLimiter stay at
  // production defaults in server-e2e so real-client throttling would still be caught.
  RateLimits__MessagesPendingPermitLimit: UNLIMITED,
};

/**
 * Keys a developer's shell might carry that must never leak into a test instance. They are
 * blanked (an empty env var overrides user-secrets too).
 */
const SCRUB = [
  "ASPNETCORE_URLS",
  "ASPNETCORE_HTTP_PORTS",
  "ASPNETCORE_HTTPS_PORTS",
  "Jwt__SigningKey",
  "Jwt__DevelopmentKeyFile",
  "Cors__AllowedOrigins__0",
  "Gdot__LoadUserSecrets",
  "Kt__SigningKey",
  "SealedSender__CertSigningKey",
  "Kt__DevelopmentKeyFile",
];

/** Flags that cannot be blanked (bool parsing): removed from the inherited env instead. */
const DROP = ["GDOT_TEST_HOOKS"];

/** Every child this process spawned: killed on exit so a crashed test never leaks an API. */
const live = new Set<ChildProcess>();
let exitHookInstalled = false;
function track(child: ChildProcess) {
  live.add(child);
  child.once("exit", () => live.delete(child));
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once("exit", () => {
      for (const c of live) c.kill("SIGKILL");
    });
  }
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type ApiInstance = {
  /** http://127.0.0.1:PORT (no /v1) */
  origin: string;
  /** origin + /v1 */
  apiUrl: string;
  port: number;
  log: () => string;
  /**
   * The complete output since the process started. log() keeps only the last 40,000 characters,
   * so early lines (such as the startup "JWT signing key source" line) can fall off once the
   * server has logged enough requests.
   */
  fullLog: () => string;
  exitCode: () => number | null;
  /** Resolves with the exit code when the process ends. */
  exited: Promise<number | null>;
  stop: () => Promise<void>;
};

export type StartApiOptions = {
  environment: "Testing" | "Development" | "Staging" | "Production";
  /** Connection string of the throwaway Postgres. */
  connectionString: string;
  /** Optional explicit port (used when two servers need each other's BaseUrl at boot). */
  port?: number;
  /** Extra env vars (win over defaults). */
  env?: Record<string, string>;
  /** Host to bind (default 127.0.0.1). Port is always random. */
  bindHost?: string;
};

export async function spawnApi(opts: StartApiOptions): Promise<ApiInstance & { process: ChildProcess }> {
  const port = opts.port ?? (await freePort());
  const host = opts.bindHost ?? "127.0.0.1";
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of SCRUB) env[k] = "";
  // Booleans cannot be blanked (""), so drop it entirely rather than override it.
  delete env.Gdot__LoadUserSecrets;
  for (const k of DROP) delete env[k];
  Object.assign(env, {
    ASPNETCORE_ENVIRONMENT: opts.environment,
    DOTNET_ENVIRONMENT: opts.environment,
    ASPNETCORE_URLS: `http://${host}:${port}`,
    ConnectionStrings__Default: opts.connectionString,
    // Never talk to a developer's MinIO (Testing uses in-memory storage; others get a dead endpoint).
    Minio__Endpoint: "127.0.0.1:1",
    Minio__AccessKey: "server-e2e-access",
    Minio__SecretKey: "server-e2e-secret",
    ...unlimitedRateLimitEnv,
    ...opts.env,
  });
  // Run the built dll directly (not `dotnet run`) so killing it really stops the API.
  const child = spawn("dotnet", [API_DLL], { cwd: API_DIR, env, stdio: ["ignore", "pipe", "pipe"] });
  track(child);
  let log = "";
  const fullChunks: string[] = [];
  child.stdout?.on("data", (d) => {
    fullChunks.push(String(d));
    log = (log + d).slice(-40_000);
  });
  child.stderr?.on("data", (d) => {
    fullChunks.push(String(d));
    log = (log + d).slice(-40_000);
  });
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code, sig) => resolve(code ?? (sig ? -1 : null))));

  const origin = `http://127.0.0.1:${port}`;
  return {
    process: child,
    origin,
    apiUrl: `${origin}/v1`,
    port,
    log: () => log,
    fullLog: () => fullChunks.join(""),
    // A .NET unhandled exception aborts (SIGABRT): exitCode stays null, signalCode is set.
    exitCode: () => child.exitCode ?? (child.signalCode != null ? -1 : null),
    exited,
    stop: async () => {
      if (child.exitCode != null || child.signalCode != null) return;
      child.kill("SIGTERM");
      const done = await Promise.race([exited.then(() => true), sleep(3000).then(() => false)]);
      if (!done) {
        child.kill("SIGKILL");
        await exited;
      }
    },
  };
}

/** Wait until the API answers (unauthenticated GET → 401, or 426 from a raised Client:MinVersion), or throw with the log tail. */
export async function waitReady(api: ApiInstance, timeoutMs = 120_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (api.exitCode() != null) {
      throw new Error(`API exited with ${api.exitCode()} before becoming ready:\n${api.log().slice(-4000)}`);
    }
    try {
      const res = await fetch(`${api.apiUrl}/groups`, { headers: { "X-Gdot-Client": "0.4.0" } });
      if (res.status === 401 || res.status === 426) return;
    } catch {
      /* not up yet */
    }
    await sleep(300);
  }
  await api.stop();
  throw new Error(`API not ready after ${timeoutMs} ms:\n${api.log().slice(-4000)}`);
}

export async function startApi(opts: StartApiOptions): Promise<ApiInstance> {
  const api = await spawnApi(opts);
  await waitReady(api);
  return api;
}
