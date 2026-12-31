#!/usr/bin/env node
/**
 * All-in-one isolated Detox Android E2E runner:
 *  1. Starts a throwaway Docker postgres:18-alpine container (label gdot-detox-e2e=1, never touches dev DB).
 *     With --pg=local (or GDOT_E2E_POSTGRES=local) it instead creates a throwaway database
 *     gdot_detox_e2e_<pid>_<random> on the local Postgres at 127.0.0.1:5432 and drops only that database.
 *     --pg-local-selftest (local mode only) creates and drops that database, then exits.
 *  2. Builds & starts real GdotChat.Api in Testing env (random JWT/KT keys, in-memory attachments).
 *  3. Bundles & starts the local E2E peer-bridge HTTP server (real client-stack E2EE peers).
 *  4. Starts Metro dev-client bundler pointing EXPO_PUBLIC_API_URL at the throwaway API.
 *  5. Ensures Pixel_10_Pro_XL emulator is booted and adb-reverses Metro + API ports.
 *  6. Runs `npx detox test -c android.emu.debug` (forwarding extra CLI args).
 *  7. Tears down everything it started cleanly on exit/SIGINT/SIGTERM.
 */
import { execFileSync, spawn } from "node:child_process";
import { createPrivateKey, createPublicKey, randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import {
  createLocalDatabase,
  dropAllCreatedLocalDatabases,
  localConnectionString,
  resolvePostgresMode,
} from "./local-postgres.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");
const API_DIR = path.join(ROOT, "server/GdotChat.Api");
const API_PROJECT = path.join(API_DIR, "GdotChat.Api.csproj");
const API_DLL = path.join(API_DIR, "bin/Debug/net11.0/GdotChat.Api.dll");
const AVD_NAME = process.env.GDOT_E2E_AVD || "Pixel_10_Pro_XL";
const ANDROID_SDK = process.env.ANDROID_HOME || path.join(os.homedir(), "Library/Android/sdk");
const ADB = path.join(ANDROID_SDK, "platform-tools/adb");
const EMULATOR = path.join(ANDROID_SDK, "emulator/emulator");
const UNLIMITED = String(2_147_483_647);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort(preferred) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", () => {
      if (preferred) resolve(freePort(0));
      else reject(new Error("Could not allocate port"));
    });
    srv.listen(preferred || 0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function ed25519PublicKeyBase64(seed) {
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
  const jwk = createPublicKey(createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" })).export({ format: "jwk" });
  return Buffer.from(jwk.x, "base64url").toString("base64");
}

async function waitFor(label, fn, timeoutMs) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      if (await fn()) return;
    } catch {}
    await sleep(500);
  }
  throw new Error(`[run-e2e] Timed out waiting for ${label}`);
}

function listAdbDevices() {
  try {
    const out = execFileSync(ADB, ["devices"], { encoding: "utf8" });
    return out
      .split("\n")
      .slice(1)
      .map((l) => l.trim().split(/\s+/))
      .filter((p) => p.length >= 2 && p[1] === "device")
      .map((p) => p[0]);
  } catch {
    return [];
  }
}

const children = [];
let pgContainer = null;
let startedEmulator = false;
let bundleFile = null;
let cleaning = false;
const localDbs = new Set();

async function cleanup() {
  if (cleaning) return;
  cleaning = true;
  console.log("\n[run-e2e] Cleaning up...");
  for (const c of children.reverse()) {
    try {
      if (c && c.exitCode == null && c.signalCode == null) c.kill("SIGTERM");
    } catch {}
  }
  await sleep(1000);
  for (const c of children) {
    try {
      if (c && c.exitCode == null && c.signalCode == null) c.kill("SIGKILL");
    } catch {}
  }
  if (startedEmulator) {
    for (const dev of listAdbDevices()) {
      if (dev.startsWith("emulator-")) {
        try { execFileSync(ADB, ["-s", dev, "emu", "kill"], { stdio: "ignore" }); } catch {}
      }
    }
  }
  if (pgContainer) {
    try { execFileSync("docker", ["rm", "-f", pgContainer], { stdio: "ignore" }); } catch {}
    pgContainer = null;
  }
  if (bundleFile) {
    try { fs.rmSync(bundleFile, { force: true }); } catch {}
    bundleFile = null;
  }
  dropAllCreatedLocalDatabases(localDbs);
}

process.on("exit", () => dropAllCreatedLocalDatabases(localDbs));

process.on("SIGINT", () => void cleanup().finally(() => process.exit(130)));
process.on("SIGTERM", () => void cleanup().finally(() => process.exit(143)));

async function main() {
  const pg = resolvePostgresMode(process.argv.slice(2), process.env);
  const selftest = pg.args.includes("--pg-local-selftest");
  const extraArgs = pg.args.filter((a) => a !== "--pg-local-selftest");
  const doBuild = extraArgs.includes("--build");
  const detoxArgs = extraArgs.filter((a) => a !== "--build");

  if (selftest) {
    if (pg.mode !== "local") throw new Error("[run-e2e] --pg-local-selftest requires --pg=local");
    const name = createLocalDatabase(localDbs);
    console.log("[run-e2e] selftest created " + name);
    dropAllCreatedLocalDatabases(localDbs);
    console.log("[run-e2e] selftest dropped " + name);
    return;
  }

  const apiPort = await freePort(Number(process.env.GDOT_E2E_API_PORT || 5066));
  const bridgePort = await freePort(5099);
  const metroPort = Number(process.env.GDOT_E2E_METRO_PORT || 8081);
  const pgPassword = randomBytes(12).toString("hex");
  const containerName = `gdot-detox-pg-${process.pid}`;

  let pgPort;
  let localDbName = null;
  if (pg.mode === "local") {
    localDbName = createLocalDatabase(localDbs);
    pgPort = 5432;
    console.log(`[run-e2e] Created throwaway local Postgres database ${localDbName} on 127.0.0.1:5432`);
  } else {
  console.log(`[run-e2e] Starting throwaway Postgres (${containerName})...`);
  pgContainer = execFileSync(
    "docker",
    [
      "run", "-d", "--rm",
      "--name", containerName,
      "--label", "gdot-detox-e2e=1",
      "-e", "POSTGRES_USER=gdot",
      "-e", `POSTGRES_PASSWORD=${pgPassword}`,
      "-e", "POSTGRES_DB=gdot_detox_e2e",
      "-p", "127.0.0.1::5432",
      "postgres:18-alpine",
    ],
    { encoding: "utf8" },
  ).trim();

  const portLine = execFileSync("docker", ["port", pgContainer, "5432/tcp"], { encoding: "utf8" }).trim().split("\n")[0];
  pgPort = Number(portLine.split(":").pop());
  await waitFor("postgres", () => {
    execFileSync("docker", ["exec", pgContainer, "pg_isready", "-U", "gdot", "-d", "gdot_detox_e2e"], { stdio: "ignore" });
    return true;
  }, 60_000);
  }

  console.log("[run-e2e] Building GdotChat.Api...");
  execFileSync("dotnet", ["build", API_PROJECT, "-nologo", "-v", "q"], { cwd: ROOT, stdio: "inherit" });

  const ktSeed = randomBytes(32);
  const ktPublicKey = ed25519PublicKeyBase64(ktSeed);
  const connectionString = localDbName
    ? localConnectionString(localDbName)
    : `Host=127.0.0.1;Port=${pgPort};Database=gdot_detox_e2e;Username=gdot;Password=${pgPassword}`;
  const apiUrl = `http://127.0.0.1:${apiPort}/v1`;

  console.log(`[run-e2e] Starting GdotChat.Api on ${apiUrl}...`);
  const apiEnv = {
    ...process.env,
    DOTNET_ROLL_FORWARD: "Major",
    ASPNETCORE_ENVIRONMENT: "Testing",
    DOTNET_ENVIRONMENT: "Testing",
    ASPNETCORE_URLS: `http://127.0.0.1:${apiPort}`,
    ConnectionStrings__Default: connectionString,
    Jwt__SigningKey: randomBytes(32).toString("hex"),
    Kt__SigningKey: ktSeed.toString("base64"),
    GDOT_TEST_HOOKS: "1",
    Minio__Endpoint: "127.0.0.1:1",
    Minio__AccessKey: "detox-e2e-access",
    Minio__SecretKey: "detox-e2e-secret",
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
  };
  for (const k of ["ASPNETCORE_HTTP_PORTS", "ASPNETCORE_HTTPS_PORTS", "Jwt__DevelopmentKeyFile", "Kt__DevelopmentKeyFile", "Cors__AllowedOrigins__0", "SealedSender__CertSigningKey"]) {
    apiEnv[k] = "";
  }
  delete apiEnv.Gdot__LoadUserSecrets;
  const apiProc = spawn("dotnet", [API_DLL], { cwd: API_DIR, env: apiEnv, stdio: ["ignore", "pipe", "pipe"] });
  children.push(apiProc);
  let apiLog = "";
  apiProc.stdout?.on("data", (d) => (apiLog = (apiLog + d).slice(-8000)));
  apiProc.stderr?.on("data", (d) => (apiLog = (apiLog + d).slice(-8000)));
  try {
    await waitFor("GdotChat.Api", async () => {
      if (apiProc.exitCode != null) return true;
      const r = await fetch(`${apiUrl}/groups`, { headers: { "X-Gdot-Client": "0.4.0" } });
      return r.status === 401 || r.status === 426;
    }, 90_000);
    if (apiProc.exitCode != null) throw new Error(`API exited ${apiProc.exitCode}:\n${apiLog}`);
  } catch (e) {
    console.error("[run-e2e] GdotChat.Api log tail:\n" + apiLog);
    throw e;
  }

  console.log("[run-e2e] Bundling & starting peer-bridge...");
  fs.mkdirSync(path.join(ROOT, "node_modules/.cache"), { recursive: true });
  bundleFile = path.join(ROOT, `node_modules/.cache/gdot-peer-bridge-${process.pid}.cjs`);
  await esbuild.build({
    entryPoints: [path.join(__dirname, "peer-bridge.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node20",
    loader: { ".gz": "binary" },
    outfile: bundleFile,
    define: { __DEV__: "true" },
    alias: {
      "@": ROOT,
      "react-native-quick-crypto": path.join(ROOT, "lib/test/quick-crypto-stub.ts"),
      "expo-crypto": path.join(ROOT, "lib/test/expo-crypto-stub.ts"),
      "gdot-hardware-keys": path.join(ROOT, "lib/test/gdot-hardware-keys-module-stub.ts"),
      "gdot-tls-pinning": path.join(ROOT, "lib/test/gdot-tls-pinning-module-stub.ts"),
      "gdot-apk-updater": path.join(ROOT, "lib/test/gdot-apk-updater-module-stub.ts"),
      "gdot-background-sync": path.join(ROOT, "lib/test/gdot-background-sync-module-stub.ts"),
      "expo-constants": path.join(ROOT, "lib/test/expo-constants-stub.ts"),
      "expo-secure-store": path.join(ROOT, "lib/test/expo-secure-store-stub.ts"),
      "expo-local-authentication": path.join(ROOT, "lib/test/expo-local-authentication-stub.ts"),
      "@react-native-async-storage/async-storage": path.join(ROOT, "lib/test/async-storage-stub.ts"),
    },
    plugins: [{
      // Type-only re-exports; esbuild cannot see the erased "export type" declarations.
      name: "expo-modules-core-type-only-global",
      setup(build) {
        build.onLoad({ filter: /expo-modules-core\/build\/ts-declarations\/global\.js$/ }, () => ({ contents: "", loader: "js" }));
      },
    }, {
      name: "rn-stub",
      setup(build) {
        build.onResolve({ filter: /^react-native($|\/)/ }, () => ({
          path: path.join(ROOT, "e2e/harness/rn-node-stub.ts"),
        }));
      },
    }],
    external: ["better-sqlite3", "@signalapp/libsignal-client"],
  });
  const bridgeProc = spawn(process.execPath, [bundleFile], {
    cwd: ROOT,
    env: {
      ...process.env,
      EXPO_PUBLIC_API_URL: apiUrl,
      EXPO_PUBLIC_KT_PUBLIC_KEY: ktPublicKey,
      GDOT_E2E_BRIDGE_PORT: String(bridgePort),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(bridgeProc);
  bridgeProc.stderr?.on("data", (d) => process.stderr.write(`[peer-bridge] ${d}`));
  await waitFor("peer-bridge", async () => {
    const r = await fetch(`http://127.0.0.1:${bridgePort}/health`);
    return r.ok;
  }, 30_000);

  if (doBuild) {
    console.log("[run-e2e] Building Android intranetDebug + androidTest APKs...");
    execFileSync("npx", ["detox", "build", "-c", "android.emu.debug"], {
      cwd: ROOT,
      stdio: "inherit",
      env: {
        ...process.env,
        GDOT_E2E_API_PORT: String(apiPort),
        GDOT_E2E_METRO_PORT: String(metroPort),
        EXPO_PUBLIC_API_URL: apiUrl,
        EXPO_PUBLIC_KT_PUBLIC_KEY: ktPublicKey,
      },
    });
  }

  console.log(`[run-e2e] Starting Metro on port ${metroPort} (EXPO_PUBLIC_API_URL=${apiUrl})...`);
  const metroProc = spawn("npx", ["expo", "start", "--dev-client", "--port", String(metroPort), "--clear"], {
    cwd: ROOT,
    env: {
      ...process.env,
      EXPO_PUBLIC_API_URL: apiUrl,
      EXPO_PUBLIC_KT_PUBLIC_KEY: ktPublicKey,
      CI: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(metroProc);
  await waitFor("Metro", async () => {
    const r = await fetch(`http://127.0.0.1:${metroPort}/status`);
    return r.ok && (await r.text()).includes("packager-status:running");
  }, 90_000);

  let devices = listAdbDevices();
  if (devices.length === 0) {
    console.log(`[run-e2e] Booting emulator ${AVD_NAME}...`);
    const emuProc = spawn(EMULATOR, ["-avd", AVD_NAME, "-no-audio", "-no-boot-anim", "-no-snapshot-save"], {
      stdio: "ignore",
      detached: false,
    });
    children.push(emuProc);
    startedEmulator = true;
    await waitFor("emulator boot", () => {
      const ds = listAdbDevices();
      if (ds.length === 0) return false;
      const prop = execFileSync(ADB, ["-s", ds[0], "shell", "getprop", "sys.boot_completed"], { encoding: "utf8" }).trim();
      return prop === "1";
    }, 180_000);
    devices = listAdbDevices();
  }

  for (const dev of devices) {
    execFileSync(ADB, ["-s", dev, "reverse", `tcp:${metroPort}`, `tcp:${metroPort}`], { stdio: "ignore" });
    execFileSync(ADB, ["-s", dev, "reverse", `tcp:${apiPort}`, `tcp:${apiPort}`], { stdio: "ignore" });
  }

  console.log(`[run-e2e] Running Detox tests...`);
  const detoxProc = spawn(
    "npx",
    ["detox", "test", "-c", "android.emu.debug", ...detoxArgs],
    {
      cwd: ROOT,
      stdio: "inherit",
      env: {
        ...process.env,
        GDOT_E2E_API_PORT: String(apiPort),
        GDOT_E2E_METRO_PORT: String(metroPort),
        GDOT_E2E_API_URL: apiUrl,
        GDOT_E2E_KT_PUBLIC_KEY: ktPublicKey,
        GDOT_E2E_BRIDGE_URL: `http://127.0.0.1:${bridgePort}`,
        EXPO_PUBLIC_API_URL: apiUrl,
        EXPO_PUBLIC_KT_PUBLIC_KEY: ktPublicKey,
      },
    },
  );
  const exitCode = await new Promise((resolve) => detoxProc.on("exit", (c) => resolve(c ?? 1)));
  await cleanup();
  process.exit(exitCode);
}

main().catch(async (err) => {
  console.error(err);
  await cleanup();
  process.exit(1);
});
