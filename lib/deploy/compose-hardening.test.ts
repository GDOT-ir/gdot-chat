/**
 * FEAT-27 (Option 1): production compose hardening guard.
 * Asserts every long-running service in deploy/docker-compose.prod.yml defines a healthcheck,
 * and every service (including one-shot jobs) defines a memory limit.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(__dirname, "../..");
const composeText = readFileSync(path.join(repoRoot, "deploy/docker-compose.prod.yml"), "utf8");

interface ParsedService {
  name: string;
  body: string;
}

function parseServices(yaml: string): ParsedService[] {
  const lines = yaml.split("\n");
  const start = lines.findIndex((l) => /^services:\s*$/.test(l));
  if (start === -1) throw new Error("Missing top-level services: block");
  const services: ParsedService[] = [];
  let currentName: string | null = null;
  let currentLines: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^[a-zA-Z0-9_-]+:/.test(line)) break; // next top-level block
    const svcMatch = /^  ([a-zA-Z0-9_-]+):\s*$/.exec(line);
    if (svcMatch) {
      if (currentName) services.push({ name: currentName, body: currentLines.join("\n") });
      currentName = svcMatch[1]!;
      currentLines = [];
    } else if (currentName) {
      currentLines.push(line);
    }
  }
  if (currentName) services.push({ name: currentName, body: currentLines.join("\n") });
  return services;
}

describe("FEAT-27: deploy/docker-compose.prod.yml healthchecks and memory limits", () => {
  const services = parseServices(composeText);

  it("parses all expected production services", () => {
    const names = services.map((s) => s.name);
    for (const req of ["caddy", "api", "postgres", "minio", "redis", "prometheus", "postgres_exporter", "grafana", "glitchtip-migrate", "glitchtip-web"]) {
      expect(names).toContain(req);
    }
  });

  it("gives every long-running service (restart != no) a healthcheck", () => {
    const missing: string[] = [];
    for (const svc of services) {
      const isOneShot = /^    restart:\s*"?no"?\s*$/m.test(svc.body);
      if (isOneShot) continue;
      const hasHealthcheck = /^    healthcheck:\s*$/m.test(svc.body) && /^      test:/m.test(svc.body);
      if (!hasHealthcheck) missing.push(svc.name);
    }
    expect(missing).toEqual([]);
  });

  it("gives every service (including one-shot jobs) a memory limit", () => {
    const missing: string[] = [];
    for (const svc of services) {
      const hasDeployMem = /^          memory:\s*\S+/m.test(svc.body);
      const hasMemLimit = /^    mem_limit:\s*\S+/m.test(svc.body);
      if (!hasDeployMem && !hasMemLimit) missing.push(svc.name);
    }
    expect(missing).toEqual([]);
  });

  it("uses pinned @sha256 digests on every image (SEC-37 preserved)", () => {
    const unpinned: string[] = [];
    for (const svc of services) {
      const m = /^    image:\s*(\S+)/m.exec(svc.body);
      if (!m) continue; // locally built service (e.g. api)
      if (!/@sha256:[0-9a-f]{64}$/.test(m[1]!)) unpinned.push(svc.name);
    }
    expect(unpinned).toEqual([]);
  });
});
