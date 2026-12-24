/**
 * PERF-20 regression guard: no non-test, non-generated source file may exceed 800 lines.
 * Pre-existing larger files sit on a ratchet allow-list with their current line count as ceiling.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export const MAX_SOURCE_FILE_LINES = 800;

export const FILE_SIZE_SCAN_DIRS = Object.freeze([
  "app",
  "components",
  "lib",
  "stores",
  "providers",
] as const);

const EXCLUDED_DIRS = new Set([
  "node_modules",
  "__tests__",
  "__mocks__",
  "generated",
  "dist",
  "build",
  "out",
  "coverage",
]);

export interface FileSizeAllowlistEntry {
  trackerId: string;
  maxLines: number;
  reason: string;
}

export interface VirtualFileEntry {
  file: string;
  content: string;
}

export interface FileSizeFinding {
  file: string;
  lines: number;
  ceiling: number;
  allowlisted: boolean;
}

export interface FileSizeAuditResult {
  scannedCount: number;
  findings: FileSizeFinding[];
  newOversized: FileSizeFinding[];
  grewPastCeiling: FileSizeFinding[];
  staleAllowlistFiles: string[];
  ok: boolean;
}

export function countLines(content: string): number {
  if (content.length === 0) return 0;
  const parts = content.split(/\r?\n/);
  return content.endsWith("\n") ? parts.length - 1 : parts.length;
}

export function isExcludedFile(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/");
  const segments = norm.split("/");
  for (let i = 0; i < segments.length - 1; i++) {
    if (EXCLUDED_DIRS.has(segments[i]!)) return true;
  }
  const base = segments[segments.length - 1]!;
  if (!/\.(ts|tsx)$/.test(base)) return true;
  if (/\.(test|spec|d)\.(ts|tsx)$/.test(base)) return true;
  if (/\.generated\.(ts|tsx)$/.test(base)) return true;
  return false;
}

function walkDir(dir: string, repoRoot: string, out: VirtualFileEntry[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) continue;
      walkDir(full, repoRoot, out);
      continue;
    }
    const rel = path.relative(repoRoot, full).replace(/\\/g, "/");
    if (isExcludedFile(rel)) continue;
    out.push({ file: rel, content: readFileSync(full, "utf8") });
  }
}

export function collectFileSizeSourceFiles(repoRoot: string): VirtualFileEntry[] {
  const out: VirtualFileEntry[] = [];
  for (const d of FILE_SIZE_SCAN_DIRS) {
    walkDir(path.join(repoRoot, d), repoRoot, out);
  }
  const modulesDir = path.join(repoRoot, "modules");
  if (existsSync(modulesDir)) {
    for (const entry of readdirSync(modulesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const srcDir = path.join(modulesDir, entry.name, "src");
      if (existsSync(srcDir)) walkDir(srcDir, repoRoot, out);
    }
  }
  out.sort((a, b) => a.file.localeCompare(b.file));
  return out;
}

export function auditFileSizes(
  files: readonly VirtualFileEntry[],
  allowlist: Readonly<Record<string, FileSizeAllowlistEntry>>,
  maxLines: number = MAX_SOURCE_FILE_LINES,
): FileSizeAuditResult {
  const findings: FileSizeFinding[] = [];
  const newOversized: FileSizeFinding[] = [];
  const grewPastCeiling: FileSizeFinding[] = [];
  const seenFiles = new Map<string, number>();

  for (const entry of files) {
    const rel = entry.file.replace(/\\/g, "/");
    if (isExcludedFile(rel)) continue;
    const lines = countLines(entry.content);
    seenFiles.set(rel, lines);

    const allowed = allowlist[rel];
    if (lines <= maxLines) continue;

    const ceiling = allowed ? allowed.maxLines : maxLines;
    const finding: FileSizeFinding = {
      file: rel,
      lines,
      ceiling,
      allowlisted: Boolean(allowed),
    };
    findings.push(finding);
    if (!allowed) {
      newOversized.push(finding);
    } else if (lines > allowed.maxLines) {
      grewPastCeiling.push(finding);
    }
  }

  const staleAllowlistFiles: string[] = [];
  for (const file of Object.keys(allowlist).sort()) {
    const lines = seenFiles.get(file);
    if (lines === undefined || lines <= maxLines) {
      staleAllowlistFiles.push(file);
    }
  }

  const ok =
    newOversized.length === 0 &&
    grewPastCeiling.length === 0 &&
    staleAllowlistFiles.length === 0;

  return {
    scannedCount: seenFiles.size,
    findings,
    newOversized,
    grewPastCeiling,
    staleAllowlistFiles,
    ok,
  };
}
