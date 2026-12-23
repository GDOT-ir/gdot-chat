/**
 * SEC-09: server/docker-compose.yml carries no password and no insecure default; every secret is
 * a required `${VAR:?...}` reference, and server/.env.example lists each of them with an empty
 * placeholder. Reads only the committed files (never server/.env).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../..");
const compose = readFileSync(path.join(root, "server/docker-compose.yml"), "utf8");
const example = readFileSync(path.join(root, "server/.env.example"), "utf8");

const REQUIRED = ["POSTGRES_PASSWORD", "MINIO_ROOT_USER", "MINIO_ROOT_PASSWORD"];
const COMPOSE_ENV_KEY: Record<string, string> = {
  POSTGRES_PASSWORD: "POSTGRES_PASSWORD",
  MINIO_ROOT_USER: "RUSTFS_ACCESS_KEY",
  MINIO_ROOT_PASSWORD: "RUSTFS_SECRET_KEY",
};

function envValue(key: string): string | undefined {
  const composeKey = COMPOSE_ENV_KEY[key] ?? key;
  const line = compose.split("\n").find((l) => l.trim().startsWith(`${composeKey}:`));
  return line?.slice(line.indexOf(":") + 1).trim();
}

describe("SEC-09: compose secrets", () => {
  it.each(REQUIRED)("%s is a required env reference with no default", (key) => {
    const v = envValue(key);
    expect(v).toMatch(new RegExp(`^\\$\\{${key}:\\?[^}]+\\}$`));
  });

  it("no literal password or ':-' default for a secret anywhere in the file", () => {
    expect(compose).not.toMatch(/gdot_dev|change_me|gdotminio/);
    for (const l of compose.split("\n")) {
      if (/PASSWORD|SECRET|ROOT_USER|ACCESS_KEY/.test(l) && !l.trim().startsWith("#")) {
        expect(l).not.toMatch(/:-[^}]/);
      }
    }
  });

  it("server/.env.example names every required variable with an empty placeholder", () => {
    const keys = new Map(
      example
        .split("\n")
        .filter((l) => /^[A-Z0-9_]+=/.test(l))
        .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)] as const),
    );
    for (const k of REQUIRED) expect(keys.get(k)).toBe("");
    // Every ${VAR} the compose file reads is documented.
    for (const m of compose.matchAll(/\$\{([A-Z0-9_]+)[:}]/g)) expect(keys.has(m[1]!)).toBe(true);
  });

  it("services stay bound to localhost", () => {
    const ports = [...compose.matchAll(/- "([^"]+)"/g)].map((m) => m[1]!);
    expect(ports.length).toBeGreaterThan(0);
    for (const p of ports) expect(p.startsWith("127.0.0.1:")).toBe(true);
  });
});
