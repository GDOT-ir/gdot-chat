/**
 * SEC-37 regression guard: every Dockerfile FROM / # syntax= / COPY --from=<image> and every
 * docker-compose / compose YAML image: reference must be pinned by immutable SHA-256 digest
 * (@sha256:<64 hex>).
 *
 * Handles:
 *   - Multi-stage builds (FROM <earlier-stage-alias> and COPY --from=<alias|index>)
 *   - FROM scratch
 *   - Dockerfile ARG substitution (global ARG defaults; unresolvable ARG without default fails)
 *   - --platform=... flags on FROM
 *   - # syntax=<frontend-image> BuildKit directives
 *   - Compose files (parsed via the yaml package)
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";

export const DIGEST_PIN_RE = /@sha256:[0-9a-f]{64}$/;

export interface DockerPinAllowlistEntry {
  trackerId: string;
  reason: string;
}

export interface DockerImageRef {
  id: string; // "<file>::<image>"
  file: string;
  source: "dockerfile-from" | "dockerfile-syntax" | "dockerfile-copy-from" | "compose-image";
  image: string;
  line?: number;
  pinned: boolean;
  reason: string;
}

export interface DockerPinAuditResult {
  refs: DockerImageRef[];
  violations: DockerImageRef[];
  unexpectedViolations: DockerImageRef[];
  staleAllowlistIds: string[];
}

export interface VirtualFile {
  file: string;
  content: string;
}

const SKIP_DIRS = new Set(["node_modules", ".git", "android", "ios", "dist", "build", ".expo", "coverage"]);

function isDockerfileName(name: string): boolean {
  return name === "Dockerfile" || name.startsWith("Dockerfile.") || name.endsWith(".Dockerfile");
}

function isComposeName(name: string): boolean {
  return /^(?:docker-)?compose(?:[.-][^/]+)?.ya?ml$/i.test(name);
}

export function collectDockerFiles(repoRoot: string): VirtualFile[] {
  const rels: string[] = [];
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(path.join(dir, entry.name));
      } else if (entry.isFile() && (isDockerfileName(entry.name) || isComposeName(entry.name))) {
        rels.push(path.relative(repoRoot, path.join(dir, entry.name)).replace(/\\/g, "/"));
      }
    }
  };
  walk(repoRoot);
  rels.sort();
  return rels.map((file) => ({
    file,
    content: readFileSync(path.join(repoRoot, file), "utf8"),
  }));
}

function substituteArgs(input: string, args: Map<string, string>): { value: string; unresolved: string[] } {
  const unresolved: string[] = [];
  const value = input.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?-([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_m, brVar, defVal, bareVar) => {
    const name = (brVar ?? bareVar) as string;
    if (args.has(name) && args.get(name) !== "") return args.get(name)!;
    if (defVal !== undefined && defVal !== "") return defVal as string;
    unresolved.push(name);
    return _m;
  });
  return { value, unresolved };
}

function parseDockerfile(file: string, content: string): DockerImageRef[] {
  const refs: DockerImageRef[] = [];
  const globalArgs = new Map<string, string>();
  const stageAliases = new Set<string>();
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    const line = i + 1;

    // BuildKit frontend directive: # syntax=docker/dockerfile:1.7
    const syntaxMatch = trimmed.match(/^#\s*syntax\s*=\s*(\S+)/i);
    if (syntaxMatch) {
      const image = syntaxMatch[1];
      const pinned = DIGEST_PIN_RE.test(image);
      refs.push({
        id: `${file}::${image}`,
        file,
        source: "dockerfile-syntax",
        image,
        line,
        pinned,
        reason: pinned ? "pinned by sha256 digest" : "BuildKit # syntax= directive is not pinned by @sha256:<64 hex>",
      });
      continue;
    }

    if (!trimmed || trimmed.startsWith("#")) continue;

    // Track ARG defaults (before or between stages; global ARG scope)
    const argMatch = trimmed.match(/^ARG\s+([A-Za-z_][A-Za-z0-9_]*)(?:=(.*))?$/i);
    if (argMatch) {
      const name = argMatch[1];
      let val = (argMatch[2] ?? "").trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (val) globalArgs.set(name, val);
      continue;
    }

    // FROM [--platform=...] <image> [AS <alias>]
    const fromMatch = trimmed.match(/^FROM\s+(.+)$/i);
    if (fromMatch) {
      const tokens = fromMatch[1].trim().split(/\s+/).filter((t) => !t.startsWith("--"));
      if (tokens.length === 0) continue;
      const rawImage = tokens[0];
      const asIdx = tokens.findIndex((t, idx) => idx > 0 && t.toLowerCase() === "as");
      const alias = asIdx >= 0 ? tokens[asIdx + 1]?.toLowerCase() : undefined;

      const resolved = substituteArgs(rawImage, globalArgs);
      const image = resolved.value;

      if (image.toLowerCase() === "scratch" || stageAliases.has(image.toLowerCase())) {
        if (alias) stageAliases.add(alias);
        continue;
      }

      if (alias) stageAliases.add(alias);

      if (resolved.unresolved.length > 0) {
        refs.push({
          id: `${file}::${rawImage}`,
          file,
          source: "dockerfile-from",
          image: rawImage,
          line,
          pinned: false,
          reason: `ARG ${resolved.unresolved.join(", ")} has no pinned default value`,
        });
      } else {
        const pinned = DIGEST_PIN_RE.test(image);
        refs.push({
          id: `${file}::${image}`,
          file,
          source: "dockerfile-from",
          image,
          line,
          pinned,
          reason: pinned ? "pinned by sha256 digest" : "FROM image is not pinned by @sha256:<64 hex>",
        });
      }
      continue;
    }

    // COPY --from=<stage-or-image>
    const copyFromMatch = trimmed.match(/^COPY\s+(?:--[a-z-]+(?:=\S+)?\s+)*--from=([^\s]+)/i);
    if (copyFromMatch) {
      const rawFrom = copyFromMatch[1];
      if (/^\d+$/.test(rawFrom) || stageAliases.has(rawFrom.toLowerCase())) continue;
      const resolved = substituteArgs(rawFrom, globalArgs);
      const image = resolved.value;
      const pinned = resolved.unresolved.length === 0 && DIGEST_PIN_RE.test(image);
      refs.push({
        id: `${file}::${image}`,
        file,
        source: "dockerfile-copy-from",
        image,
        line,
        pinned,
        reason: pinned ? "pinned by sha256 digest" : "COPY --from= external image is not pinned by @sha256:<64 hex>",
      });
    }
  }

  return refs;
}

function parseComposeFile(file: string, content: string): DockerImageRef[] {
  const doc = parseYaml(content) as { services?: Record<string, { image?: unknown }> } | null;
  if (!doc || typeof doc !== "object" || !doc.services || typeof doc.services !== "object") {
    return [];
  }
  const refs: DockerImageRef[] = [];
  for (const [, svc] of Object.entries(doc.services)) {
    if (!svc || typeof svc !== "object" || typeof svc.image !== "string") continue;
    const image = svc.image.trim();
    if (!image) continue;
    const pinned = DIGEST_PIN_RE.test(image);
    refs.push({
      id: `${file}::${image}`,
      file,
      source: "compose-image",
      image,
      pinned,
      reason: pinned ? "pinned by sha256 digest" : "compose image is not pinned by @sha256:<64 hex>",
    });
  }
  return refs;
}

export function auditDockerImagePins(
  files: VirtualFile[],
  allowlist: Readonly<Record<string, DockerPinAllowlistEntry>>,
): DockerPinAuditResult {
  const refs: DockerImageRef[] = [];
  for (const f of files) {
    const baseName = path.posix.basename(f.file);
    if (isDockerfileName(baseName)) {
      refs.push(...parseDockerfile(f.file, f.content));
    } else if (isComposeName(baseName)) {
      refs.push(...parseComposeFile(f.file, f.content));
    }
  }

  const violations = refs.filter((r) => !r.pinned);
  const violationIds = new Set(violations.map((v) => v.id));
  const unexpectedViolations = violations.filter((v) => !(v.id in allowlist));
  const staleAllowlistIds = Object.keys(allowlist).filter((id) => !violationIds.has(id)).sort();

  return { refs, violations, unexpectedViolations, staleAllowlistIds };
}
