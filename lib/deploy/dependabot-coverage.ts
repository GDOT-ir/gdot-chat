/**
 * SEC-37 companion guard: pinned Docker images and compose services must stay patched via
 * Dependabot. Verifies .github/dependabot.yml (version 2) has:
 *   - a scheduled docker entry for every directory containing a Dockerfile;
 *   - a scheduled docker-compose entry for every directory containing a Compose YAML file
 *     (matching dependabot-core FILENAME_REGEX);
 *   - baseline scheduled entries for npm:/, nuget:/server, and github-actions:/;
 *   - no stale docker or docker-compose entries pointing to directories without matching files.
 *
 * Note: GitHub Dependabot uses package-ecosystem "docker" for Dockerfiles and the separate
 * package-ecosystem "docker-compose" (GA since Feb 2025) for Compose files.
 */
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";

export interface DependabotUpdateEntry {
  "package-ecosystem"?: string;
  directory?: string;
  directories?: string[];
  schedule?: { interval?: string };
}

export interface DependabotConfig {
  version?: number;
  updates?: DependabotUpdateEntry[];
}

export interface DependabotCoverageResult {
  dockerfileDirs: string[];
  composeDirs: string[];
  missingEntries: string[];
  missingSchedules: string[];
  staleDockerEntries: string[];
  ok: boolean;
}

const SKIP_DIRS = new Set(["node_modules", ".git", "android", "ios", "dist", "build", ".expo", "coverage"]);

export function isDockerfileName(name: string): boolean {
  return name === "Dockerfile" || name.startsWith("Dockerfile.") || name.endsWith(".Dockerfile");
}

/** Matches dependabot-core docker_compose FileFetcher::FILENAME_REGEX. */
export function isComposeName(name: string): boolean {
  return /^(?:docker-)?compose(?:-[\w]+)?(?:\.[\w-]+)?\.ya?ml$/i.test(name);
}

function toDependabotDir(relDir: string): string {
  const normalized = relDir.replace(/\\/g, "/").replace(/^\.\/?/, "").replace(/^\/+/, "").replace(/\/+$/, "");
  return normalized === "" ? "/" : "/" + normalized;
}

export function discoverContainerDirectories(repoRoot: string): {
  dockerfileDirs: string[];
  composeDirs: string[];
} {
  const dockerSet = new Set<string>();
  const composeSet = new Set<string>();

  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(path.join(dir, entry.name));
      } else if (entry.isFile()) {
        const relDir = toDependabotDir(path.relative(repoRoot, dir));
        if (isDockerfileName(entry.name)) dockerSet.add(relDir);
        if (isComposeName(entry.name)) composeSet.add(relDir);
      }
    }
  };

  walk(repoRoot);
  return {
    dockerfileDirs: [...dockerSet].sort(),
    composeDirs: [...composeSet].sort(),
  };
}

function entryDirectories(entry: DependabotUpdateEntry): string[] {
  const raw = Array.isArray(entry.directories)
    ? entry.directories
    : typeof entry.directory === "string"
      ? [entry.directory]
      : [];
  return raw.map((d) => toDependabotDir(d));
}

export function auditDependabotCoverage(
  dependabotYaml: string,
  dockerfileDirs: string[],
  composeDirs: string[],
  baselineEntries: readonly (readonly [string, string])[] = [
    ["npm", "/"],
    ["nuget", "/server"],
    ["github-actions", "/"],
  ],
): DependabotCoverageResult {
  const cfg = parseYaml(dependabotYaml) as DependabotConfig | null;
  if (!cfg || cfg.version !== 2 || !Array.isArray(cfg.updates)) {
    return {
      dockerfileDirs: [...dockerfileDirs].sort(),
      composeDirs: [...composeDirs].sort(),
      missingEntries: ["dependabot.yml must declare version: 2 and an updates array"],
      missingSchedules: [],
      staleDockerEntries: [],
      ok: false,
    };
  }

  const covered = new Set<string>();
  const missingSchedules: string[] = [];
  const configuredDockerDirs = new Set<string>();
  const configuredComposeDirs = new Set<string>();

  for (const entry of cfg.updates) {
    const eco = entry["package-ecosystem"];
    if (typeof eco !== "string" || eco.trim() === "") continue;
    for (const dir of entryDirectories(entry)) {
      const key = eco + ":" + dir;
      covered.add(key);
      if (!entry.schedule?.interval) {
        missingSchedules.push(key);
      }
      if (eco === "docker") configuredDockerDirs.add(dir);
      if (eco === "docker-compose") configuredComposeDirs.add(dir);
    }
  }

  const required = new Set<string>();
  for (const [eco, dir] of baselineEntries) required.add(eco + ":" + toDependabotDir(dir));
  for (const dir of dockerfileDirs) required.add("docker:" + toDependabotDir(dir));
  for (const dir of composeDirs) required.add("docker-compose:" + toDependabotDir(dir));

  const missingEntries = [...required].filter((k) => !covered.has(k)).sort();

  const dockerDirSet = new Set(dockerfileDirs.map(toDependabotDir));
  const composeDirSet = new Set(composeDirs.map(toDependabotDir));
  const staleDockerEntries = [
    ...[...configuredDockerDirs].filter((d) => !dockerDirSet.has(d)).map((d) => "docker:" + d),
    ...[...configuredComposeDirs].filter((d) => !composeDirSet.has(d)).map((d) => "docker-compose:" + d),
  ].sort();

  const ok = missingEntries.length === 0 && missingSchedules.length === 0 && staleDockerEntries.length === 0;
  return {
    dockerfileDirs: [...dockerDirSet].sort(),
    composeDirs: [...composeDirSet].sort(),
    missingEntries,
    missingSchedules: [...missingSchedules].sort(),
    staleDockerEntries,
    ok,
  };
}
