/**
 * SEC-05 end to end: real Kestrel processes on real sockets. Verifies the security response headers
 * on success and error responses, that no "Server" banner is sent, and that a Staging server behind a
 * loopback reverse proxy (X-Forwarded-Proto: https, realistic Host) returns Strict-Transport-Security.
 */
import { randomBytes } from "node:crypto";
import http from "node:http";

import { afterEach, describe, expect, inject, it } from "vitest";

import { sleep, spawnApi, startApi, type ApiInstance } from "@/lib/test/server-e2e/api-process";

const CLIENT_VERSION = "0.4.0";
const running: ApiInstance[] = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map((a) => a.stop()));
});

function baseEnv(): Record<string, string> {
  return {
    Database__MigrateOnStartup: "false",
    Jwt__SigningKey: randomBytes(32).toString("hex"),
    Kt__SigningKey: randomBytes(32).toString("base64"),
    SealedSender__CertSigningKey: randomBytes(32).toString("base64"),
  };
}

const EXPECTED: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  "cross-origin-resource-policy": "same-site",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
};

type RawResponse = { status: number; headers: http.IncomingHttpHeaders };

/** Raw HTTP/1.1 GET with full control over Host (fetch would not let us set it). */
function rawGet(apiUrl: string, path: string, headers: Record<string, string>): Promise<RawResponse> {
  const u = new URL(apiUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: u.hostname, port: u.port, path: u.pathname.replace(/\/$/, "") + path, method: "GET", headers },
      (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("SEC-05 security headers (live Kestrel)", () => {
  it("sends all security headers and no Server banner on 200 and 401", async () => {
    const api = await startApi({ environment: "Testing", connectionString: inject("pgConnectionString"), env: baseEnv() });
    running.push(api);
    const name = "sec" + randomBytes(4).toString("hex");
    const ok = await fetch(api.apiUrl + "/accounts/username-available?username=" + name, {
      headers: { "X-Gdot-Client": CLIENT_VERSION },
    });
    await ok.text();
    const unauth = await fetch(api.apiUrl + "/groups", { headers: { "X-Gdot-Client": CLIENT_VERSION } });
    await unauth.text();
    expect(ok.status).toBe(200);
    expect(unauth.status).toBe(401);
    for (const res of [ok, unauth]) {
      for (const [k, v] of Object.entries(EXPECTED)) expect(res.headers.get(k)).toBe(v);
      expect(res.headers.get("server")).toBeNull();
      expect(res.headers.get("strict-transport-security")).toBeNull();
    }
  });

  it("returns HSTS from a Staging server behind the loopback proxy over forwarded HTTPS", async () => {
    const api = await spawnApi({
      environment: "Staging",
      connectionString: inject("pgConnectionString"),
      env: { ...baseEnv(), https_port: "443" },
    });
    running.push(api);
    const viaProxy = (proto: string | null, host = "api.gdot.example") =>
      rawGet(api.apiUrl, "/accounts/username-available?username=sec" + randomBytes(4).toString("hex"), {
        Host: host,
        "X-Gdot-Client": CLIENT_VERSION,
        ...(proto ? { "X-Forwarded-Proto": proto } : {}),
      });
    // Staging redirects plain HTTP, so wait for readiness with our own forwarded-HTTPS probe.
    let res: RawResponse | null = null;
    const until = Date.now() + 120_000;
    while (Date.now() < until) {
      if (api.exitCode() != null) throw new Error("Staging API exited:\n" + api.log().slice(-4000));
      try {
        res = await viaProxy("https");
        break;
      } catch {
        await sleep(300);
      }
    }
    if (!res) throw new Error("Staging API not ready:\n" + api.log().slice(-4000));
    expect(res.status).toBe(200);
    expect(res.headers["strict-transport-security"]).toBe("max-age=31536000; includeSubDomains");
    expect(res.headers["server"]).toBeUndefined();
    for (const [k, v] of Object.entries(EXPECTED)) expect(res.headers[k]).toBe(v);

    const plain = await viaProxy(null);
    expect(plain.status).toBe(307);
    expect(plain.headers["strict-transport-security"]).toBeUndefined();
    expect(plain.headers["x-content-type-options"]).toBe("nosniff");
  });
});
