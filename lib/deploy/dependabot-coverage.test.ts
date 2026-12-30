import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  auditDependabotCoverage,
  discoverContainerDirectories,
} from "./dependabot-coverage";

const repoRoot = path.resolve(__dirname, "../..");

describe("SEC-37 companion guard: Dependabot container & ecosystem coverage", () => {
  it("real .github/dependabot.yml covers every Dockerfile dir, compose dir, and baseline ecosystem", () => {
    const yaml = readFileSync(path.join(repoRoot, ".github/dependabot.yml"), "utf8");
    const { dockerfileDirs, composeDirs } = discoverContainerDirectories(repoRoot);
    expect(dockerfileDirs).toEqual(["/pir/deploy", "/server/GdotChat.Api"]);
    expect(composeDirs).toEqual(["/deploy", "/pir/deploy", "/server"]);

    const result = auditDependabotCoverage(yaml, dockerfileDirs, composeDirs);
    expect(result.missingEntries).toEqual([]);
    expect(result.missingSchedules).toEqual([]);
    expect(result.staleDockerEntries).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("accepts directories arrays and valid weekly schedules in synthetic fixtures", () => {
    const yaml = [
      "version: 2",
      "updates:",
      "  - package-ecosystem: npm",
      "    directory: /",
      "    schedule: { interval: weekly }",
      "  - package-ecosystem: nuget",
      "    directory: /server",
      "    schedule: { interval: weekly }",
      "  - package-ecosystem: github-actions",
      "    directory: /",
      "    schedule: { interval: weekly }",
      "  - package-ecosystem: docker",
      "    directory: /api",
      "    schedule: { interval: weekly }",
      "  - package-ecosystem: docker-compose",
      "    directories: [/deploy, /server]",
      "    schedule: { interval: weekly }",
    ].join("\n");

    const res = auditDependabotCoverage(yaml, ["/api"], ["/deploy", "/server"]);
    expect(res.ok).toBe(true);
    expect(res.missingEntries).toEqual([]);
    expect(res.missingSchedules).toEqual([]);
    expect(res.staleDockerEntries).toEqual([]);
  });

  it("flags missing Dockerfile/compose dirs, missing schedules, missing baselines, and stale entries", () => {
    const yaml = [
      "version: 2",
      "updates:",
      "  - package-ecosystem: npm",
      "    directory: /",
      "  - package-ecosystem: docker",
      "    directory: /removed-api",
      "    schedule: { interval: weekly }",
      "  - package-ecosystem: docker-compose",
      "    directory: /removed-compose",
      "    schedule: { interval: weekly }",
    ].join("\n");

    const res = auditDependabotCoverage(yaml, ["/server/GdotChat.Api"], ["/deploy", "/server"]);
    expect(res.ok).toBe(false);
    expect(res.missingEntries).toEqual([
      "docker-compose:/deploy",
      "docker-compose:/server",
      "docker:/server/GdotChat.Api",
      "github-actions:/",
      "nuget:/server",
    ]);
    expect(res.missingSchedules).toEqual(["npm:/"]);
    expect(res.staleDockerEntries).toEqual(["docker-compose:/removed-compose", "docker:/removed-api"]);
  });
});
