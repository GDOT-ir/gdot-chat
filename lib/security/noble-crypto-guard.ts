import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export interface NobleImportViolation {
  file: string;
  line: number;
  pkg: string;
  snippet: string;
  findingId?: string;
  fixHint: string;
}

const SCAN_DIRS = ["app", "components", "lib", "stores", "scripts", "plugins"] as const;
const SOURCE_EXT_RE = /\.(?:ts|tsx|js|mjs|cjs)$/;
const IGNORED_DIRS = new Set(["node_modules", "dist", "build", ".expo", "__tests__", "test"]);
const ALLOWED_FAST_CRYPTO_RE = /^lib\/crypto\/fast-crypto(?:\.[a-z]+)?\.ts$/;
const TEST_FILE_RE = /(?:\.test|\.spec)\.[a-z]+$/i;
const COMMENT_LINE_RE = /^\s*(?:\/\/|\*|\/\*)/;

const NOBLE_IMPORT_RE =
  /(?:\bfrom\s+|\bimport\s*\(|\brequire\s*\()\s*["'](@noble\/(?:ciphers|hashes)(?:\/[^"']+)?)["']/g;

const PERF_32_HINTS: Readonly<Record<string, { findingId: string; fixHint: string }>> = {
  "lib/media/media-at-rest.ts": {
    findingId: "PERF-32",
    fixHint: "Migrate AES-256-GCM calls from @noble/ciphers to lib/crypto/fast-crypto.ts (native quick-crypto backend).",
  },
  "lib/backup/backup-crypto.ts": {
    findingId: "PERF-32",
    fixHint: "Migrate AES-256-GCM / HKDF / HMAC / SHA-256 calls from @noble/* to lib/crypto/fast-crypto.ts.",
  },
  "lib/history/history-protocol.ts": {
    findingId: "PERF-32",
    fixHint: "Migrate AES-256-GCM / HKDF / HMAC / SHA-256 calls from @noble/* to lib/crypto/fast-crypto.ts.",
  },
};

export function isExemptPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/");
  if (ALLOWED_FAST_CRYPTO_RE.test(norm)) return true;
  if (TEST_FILE_RE.test(norm)) return true;
  if (norm.startsWith("lib/test/") || norm.includes("/__tests__/")) return true;
  return false;
}

export function scanSourceForNobleImports(relativePath: string, source: string): NobleImportViolation[] {
  const file = relativePath.replace(/\\/g, "/");
  if (isExemptPath(file)) return [];

  const violations: NobleImportViolation[] = [];
  const lines = source.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    if (COMMENT_LINE_RE.test(raw)) continue;
    if (/^\s*import\s+type\b/.test(raw)) continue;

    NOBLE_IMPORT_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = NOBLE_IMPORT_RE.exec(raw)) !== null) {
      const pkg = m[1]!;
      const hint = PERF_32_HINTS[file] ?? {
        fixHint: "Route AES-256-GCM / HKDF / HMAC / SHA-256 through lib/crypto/fast-crypto.ts instead of importing @noble/ciphers or @noble/hashes directly.",
      };
      violations.push({
        file,
        line: i + 1,
        pkg,
        snippet: raw.trim(),
        ...hint,
      });
    }
  }
  return violations;
}

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      walkSourceFiles(full, out);
    } else if (entry.isFile() && SOURCE_EXT_RE.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

export function scanRepoForNobleImports(repoRoot: string): NobleImportViolation[] {
  const out: NobleImportViolation[] = [];
  for (const dir of SCAN_DIRS) {
    const files = walkSourceFiles(path.join(repoRoot, dir)).sort();
    for (const full of files) {
      const rel = path.relative(repoRoot, full).replace(/\\/g, "/");
      out.push(...scanSourceForNobleImports(rel, readFileSync(full, "utf8")));
    }
  }
  return out;
}

