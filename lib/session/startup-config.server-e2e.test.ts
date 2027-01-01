/**
 * SEC-02 end to end: the real API process started per environment (Development / Staging) on
 * the throwaway Postgres. Startup key rules, Swagger and CORS by environment, and the app's
 * own ApiClient talking to a Staging instance. Every instance and key file is per test.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

import { afterEach, describe, expect, inject, it } from "vitest";

import { ApiClient, ApiError } from "@/lib/api/api-client";
import { DevicesApi } from "@/lib/api/devices-api";
import { MemoryAuthStore } from "@/lib/session/memory-auth-store";
import {
  sleep,
  spawnApi,
  startApi,
  type ApiInstance,
  type StartApiOptions,
} from "@/lib/test/server-e2e/api-process";
import { createClientStack } from "@/lib/test/server-e2e/client-stack";

const running: ApiInstance[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map((a) => a.stop()));
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmpKeyFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gdot-e2e-key-"));
  tmpDirs.push(dir);
  return path.join(dir, "nested", "dev-jwt-signing-key");
}

function opts(environment: StartApiOptions["environment"], env: Record<string, string>, bindHost?: string): StartApiOptions {
  return {
    environment,
    connectionString: inject("pgConnectionString"),
    bindHost,
    // The shared Testing API already migrated the DB. Accounts are MIK accounts since Phase 1
    // step 7, so every instance runs with the identity flag and its own KT key.
    env: {
      Database__MigrateOnStartup: "false",
      Kt__SigningKey: randomBytes(32).toString("base64"),
      SealedSender__CertSigningKey: randomBytes(32).toString("base64"),
      ...env,
    },
  };
}

async function start(o: StartApiOptions) {
  const api = await startApi(o);
  running.push(api);
  return api;
}

/** Start an instance that must refuse to boot; returns its log. */
async function expectRefusal(o: StartApiOptions): Promise<string> {
  const api = await spawnApi(o);
  running.push(api);
  const code = await Promise.race([api.exited, sleep(60_000).then(() => "timeout" as const)]);
  expect(code).not.toBe("timeout");
  expect(code).not.toBe(0);
  return api.log();
}

const preflight = (api: ApiInstance, origin: string) =>
  fetch(`${api.apiUrl}/auth/login`, {
    method: "OPTIONS",
    headers: { Origin: origin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" },
  });

const realKey = () => randomBytes(48).toString("base64");

describe("SEC-02 startup rules and per-environment surface (server e2e)", () => {
  it("Staging without Jwt:SigningKey refuses to start", async () => {
    const log = await expectRefusal(opts("Staging", { Jwt__SigningKey: "" }));
    expect(log).toContain("Jwt:SigningKey is missing");
  });

  it("Development on 0.0.0.0 without an explicit key refuses to start and writes no key file", async () => {
    const keyFile = tmpKeyFile();
    const log = await expectRefusal(
      opts("Development", { Jwt__SigningKey: "", Jwt__DevelopmentKeyFile: keyFile }, "0.0.0.0"),
    );
    expect(log).toContain("non-loopback");
    expect(fs.existsSync(keyFile)).toBe(false);
  });

  it("Development on 0.0.0.0 with an explicit key starts (the current LAN dev flow)", async () => {
    const api = await start(opts("Development", { Jwt__SigningKey: realKey() }, "0.0.0.0"));
    expect(api.fullLog()).toContain("JWT signing key source: Configured");
  });

  it("Development on localhost without a key generates a 0600 per-machine key and reuses it after restart", async () => {
    const keyFile = tmpKeyFile();
    const env = { Jwt__SigningKey: "", Jwt__DevelopmentKeyFile: keyFile };
    const first = await start(opts("Development", env));
    expect(first.fullLog()).toContain("JWT signing key source: DevelopmentGenerated");
    expect(fs.existsSync(keyFile)).toBe(true);
    expect(fs.statSync(keyFile).mode & 0o777).toBe(0o600);
    const key = fs.readFileSync(keyFile, "utf8").trim();
    expect(Buffer.from(key, "base64")).toHaveLength(64);

    // Dev surface: Swagger on, any-origin CORS.
    expect((await fetch(`${first.origin}/swagger/v1/swagger.json`)).status).toBe(200);
    expect((await preflight(first, "https://anything.example")).headers.get("access-control-allow-origin")).toBe("*");

    const user = await createClientStack("devkey", { baseUrl: first.apiUrl });
    await first.stop();

    const second = await start(opts("Development", env));
    expect(second.fullLog()).toContain("JWT signing key source: DevelopmentKeyFile");
    expect(fs.readFileSync(keyFile, "utf8").trim()).toBe(key);
    // The token minted by the first run is still valid: same per-machine key.
    const store = new MemoryAuthStore();
    await store.setTokens({
      accessToken: (await user.authStore.getAccessToken())!,
      refreshToken: "offline.none",
      accessTokenExpiresAt: (await user.authStore.getAccessTokenExpiresAt())!,
      userId: user.userId,
      deviceId: user.deviceId,
    });
    const devices = await new DevicesApi(new ApiClient(store, second.apiUrl)).listMyDevices();
    expect(devices.map((d) => d.deviceId)).toContain(user.deviceId);
  });

  it("Staging: no Swagger, CORS only for configured origins, the app client works with the real key", async () => {
    const api = await start(
      opts("Staging", { Jwt__SigningKey: realKey(), Cors__AllowedOrigins__0: "https://app.gdot.example" }),
    );
    expect(api.fullLog()).toContain("JWT signing key source: Configured");
    expect((await fetch(`${api.origin}/swagger/v1/swagger.json`)).status).toBe(404);
    expect((await fetch(`${api.origin}/swagger/index.html`)).status).toBe(404);
    expect((await preflight(api, "https://app.gdot.example")).headers.get("access-control-allow-origin")).toBe(
      "https://app.gdot.example",
    );
    expect((await preflight(api, "https://evil.example")).headers.get("access-control-allow-origin")).toBeNull();

    const stack = await createClientStack("staging", { baseUrl: api.apiUrl });
    expect((await stack.devicesApi.listMyDevices()).map((d) => d.deviceId)).toContain(stack.deviceId);
  });

  it("step 11: a server that needs a newer app answers 426 and the app's own client raises the update screen", async () => {
    const { getAppGateState, resetAppGateForTests } = await import("@/lib/app-gate/app-gate");
    const { AccountsApi } = await import("@/lib/api/accounts-api");
    resetAppGateForTests();
    const min = `${50 + Math.floor(Math.random() * 40)}.0.0`;
    const api = await start(opts("Staging", { Jwt__SigningKey: realKey(), Client__MinVersion: min }));
    const accounts = new AccountsApi(new ApiClient(new MemoryAuthStore(), api.apiUrl));
    const err = await accounts.usernameAvailable(`u${Date.now()}`).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(426);
    expect(getAppGateState()).toEqual({ kind: "UPGRADE_REQUIRED", minVersion: min });
    // Phase 2 round 0: the composer reads the same gate state and turns send off.
    const { composerBlock } = await import("@/lib/identity/composer-block");
    expect(composerBlock({ appGate: getAppGateState() })?.reason).toBe("upgrade_required");
    resetAppGateForTests();
    expect(composerBlock({ appGate: getAppGateState() })).toBeNull();
  });

  it("a token signed by one instance's key is rejected by an instance with another key", async () => {
    const a = await start(opts("Staging", { Jwt__SigningKey: realKey() }));
    const b = await start(opts("Staging", { Jwt__SigningKey: realKey() }));
    const user = await createClientStack("keyA", { baseUrl: a.apiUrl });
    const store = new MemoryAuthStore();
    await store.setTokens({
      accessToken: (await user.authStore.getAccessToken())!,
      refreshToken: "offline.none",
      accessTokenExpiresAt: (await user.authStore.getAccessTokenExpiresAt())!,
      userId: user.userId,
      deviceId: user.deviceId,
    });
    await expect(new DevicesApi(new ApiClient(store, b.apiUrl)).listMyDevices()).rejects.toBeInstanceOf(ApiError);
  });
});
