/**
 * SEC-02 end to end: real Kestrel processes behind a simulated same-machine reverse proxy. The test
 * process connects over loopback (127.0.0.1 = trusted proxy by default) and sets the forwarded
 * client-IP header itself, exactly as Nginx/Caddy/Cloudflare would. Each test gets its own API
 * process (fresh limiter state) with a tight username-check limit.
 */
import { randomBytes } from "node:crypto";

import { afterEach, describe, expect, inject, it } from "vitest";

import { startApi, type ApiInstance } from "@/lib/test/server-e2e/api-process";

const CLIENT_VERSION = "0.4.0";
const running: ApiInstance[] = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map((a) => a.stop()));
});

async function startTight(extra: Record<string, string> = {}): Promise<ApiInstance> {
  const api = await startApi({
    environment: "Testing",
    connectionString: inject("pgConnectionString"),
    env: {
      Database__MigrateOnStartup: "false",
      Jwt__SigningKey: randomBytes(32).toString("hex"),
      Kt__SigningKey: randomBytes(32).toString("base64"),
      SealedSender__CertSigningKey: randomBytes(32).toString("base64"),
      RateLimits__UsernameCheckPermitLimit: "2",
      RateLimits__UsernameCheckWindowSeconds: "3600",
      ...extra,
    },
  });
  running.push(api);
  return api;
}

async function check(api: ApiInstance, headers: Record<string, string>): Promise<number> {
  const name = "fwd" + randomBytes(4).toString("hex");
  const res = await fetch(`${api.apiUrl}/accounts/username-available?username=${name}`, {
    headers: { "X-Gdot-Client": CLIENT_VERSION, ...headers },
  });
  await res.text();
  return res.status;
}

async function burst(api: ApiInstance, n: number, headers: () => Record<string, string>): Promise<number[]> {
  const codes: number[] = [];
  for (let i = 0; i < n; i++) codes.push(await check(api, headers()));
  return codes;
}

describe("SEC-02 forwarded headers (live Kestrel)", () => {
  it("gives two clients behind the loopback proxy independent rate-limit buckets", async () => {
    const api = await startTight();
    const c1 = await burst(api, 3, () => ({ "X-Forwarded-For": "198.51.100.10" }));
    expect(c1).toEqual([200, 200, 429]);
    const c2 = await burst(api, 2, () => ({ "X-Forwarded-For": "198.51.100.20" }));
    expect(c2).toEqual([200, 200]);
  });

  it("resolves the rightmost hop with ForwardLimit=1, so a spoofed leftmost IP cannot rotate buckets", async () => {
    const api = await startTight();
    let i = 0;
    const codes = await burst(api, 3, () => ({ "X-Forwarded-For": `192.0.2.${++i}, 198.51.100.10` }));
    expect(codes).toEqual([200, 200, 429]);
    expect(await check(api, { "X-Forwarded-For": "198.51.100.10" })).toBe(429);
  });

  it("isolates buckets by CF-Connecting-IP when configured as the client-IP header", async () => {
    const api = await startTight({ ReverseProxy__ForwardedForHeaderName: "CF-Connecting-IP" });
    let i = 0;
    // X-Forwarded-For is not the client-IP header any more: rotating it does not help.
    const ignored = await burst(api, 3, () => ({
      "CF-Connecting-IP": "198.51.100.30",
      "X-Forwarded-For": `203.0.113.${++i}`,
    }));
    expect(ignored).toEqual([200, 200, 429]);
    const other = await burst(api, 2, () => ({ "CF-Connecting-IP": "198.51.100.40" }));
    expect(other).toEqual([200, 200]);
  });

  it("never logs the raw forwarded client IP as a rate-limit key", async () => {
    const api = await startTight();
    await burst(api, 3, () => ({ "X-Forwarded-For": "198.51.100.99" }));
    expect(api.log()).not.toContain("ip:198.51.100.99");
  });
});
