/**
 * Guard test: Expo File / Directory / FileHandle values must not be cast through `unknown` or to
 * `never`. Fixtures are generated in an OS temp directory (never inside the repo) with their own
 * minimal expo-file-system type declarations, so the test does not depend on repo files.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  findExpoFileSystemCasts,
  formatExpoFsCastViolations,
} from "@/lib/security/expo-file-system-cast-guard";

const REPO_ROOT = path.resolve(__dirname, "../..");
const tempDirs: string[] = [];

const EXPO_TYPES = `
export declare class File {
  constructor(...parts: unknown[]);
  uri: string;
  exists: boolean;
  write(content: string): Promise<void>;
  delete(): void;
  open(): FileHandle;
}
export declare class Directory {
  constructor(...parts: unknown[]);
  uri: string;
  exists: boolean;
  delete(): void;
  list(): (Directory | File)[];
}
export interface FileHandle {
  readBytes(length: number): Promise<Uint8Array>;
  writeBytes(bytes: Uint8Array): Promise<void>;
  close(): void;
}
export declare const Paths: { cache: Directory; document: Directory };
`;

/** Builds an isolated project: node_modules/expo-file-system types + the given source files. */
function fixtureProject(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "gdot-expo-fs-guard-"));
  tempDirs.push(root);
  const pkg = path.join(root, "node_modules", "expo-file-system");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "expo-file-system", types: "index.d.ts" }));
  writeFileSync(path.join(pkg, "index.d.ts"), EXPO_TYPES);
  writeFileSync(
    path.join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { strict: true, module: "esnext", moduleResolution: "bundler", noEmit: true } }),
  );
  for (const [rel, text] of Object.entries(files)) {
    const full = path.join(root, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  return root;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Expo file-system cast guard", () => {
  it("flags File, Directory and FileHandle values cast through unknown or to never (synthetic bad fixture)", () => {
    const tag = Math.random().toString(36).slice(2, 8);
    const root = fixtureProject({
      "lib/bad.ts": [
        'import { Directory, File, Paths, type FileHandle } from "expo-file-system";',
        "type HandWritten = { exists: boolean; delete(): void };",
        "export function a() {",
        '  const dir = new Directory(Paths.cache, "x-' + tag + '") as unknown as HandWritten;',
        '  const file = new File(Paths.cache, "y-' + tag + '") as unknown as { write(c: string): void };',
        "  const plain = new File(Paths.cache, \"plain\");",
        "  const opened = plain.open();",
        "  const handle = opened as unknown as { readBytes(n: number): Uint8Array };",
        "  const never1 = new File(Paths.cache, \"z\") as never;",
        "  const bare = new Directory(Paths.cache) as unknown;",
        "  const paren = (new Directory(Paths.cache) as unknown) as HandWritten;",
        "  const maybe: File | null = new File(Paths.cache);",
        "  const nullable = maybe as unknown as HandWritten;",
        "  let stored: FileHandle = opened as unknown as FileHandle;",
        "  stored.close();",
        "  return [dir, never1, bare, paren, nullable];",
        "}",
      ].join("\n"),
      "lib/angle.ts": [
        'import { File, Paths } from "expo-file-system";',
        "export const f = <HandWritten>(<unknown>new File(Paths.cache));",
        "type HandWritten = { exists: boolean };",
      ].join("\n"),
    });
    const result = findExpoFileSystemCasts(root);
    const summary = result.violations.map((v) => v.file + ":" + v.line + " " + v.expoType + " " + v.cast);
    expect(summary).toEqual([
      "lib/angle.ts:2 File as unknown as HandWritten",
      "lib/bad.ts:4 Directory as unknown as HandWritten",
      "lib/bad.ts:5 File as unknown as { write(c: string): void }",
      "lib/bad.ts:8 FileHandle as unknown as { readBytes(n: number): Uint8Array }",
      "lib/bad.ts:9 File as never",
      "lib/bad.ts:10 Directory as unknown",
      "lib/bad.ts:11 Directory as unknown as HandWritten",
      "lib/bad.ts:13 File as unknown as HandWritten",
      "lib/bad.ts:14 FileHandle as unknown as FileHandle",
    ]);
    expect(formatExpoFsCastViolations(result.violations)[0]).toContain("hides the real Expo type");
  });

  it("passes real Expo types, unrelated casts, and ignores test files (synthetic good fixture)", () => {
    const root = fixtureProject({
      "lib/good.ts": [
        'import { Directory, File, Paths, type FileHandle } from "expo-file-system";',
        "export async function ok() {",
        '  const dir: Directory = new Directory(Paths.cache, "good");',
        "  if (!dir.exists) return;",
        '  const file = new File(Paths.cache, "good.json");',
        "  await file.write(\"{}\");",
        "  const handle: FileHandle = file.open();",
        "  await handle.writeBytes(new Uint8Array([1]));",
        "  handle.close();",
        '  const parsed = JSON.parse("{}") as unknown;',
        "  const route = \"/about\" as never;",
        "  const other = ({ exists: true } as unknown) as { exists: boolean };",
        "  return [dir.list().length, parsed, route, other];",
        "}",
      ].join("\n"),
      "lib/lookalike.ts": [
        "class File { exists = true; }",
        "export const f = new File() as unknown as { exists: boolean };",
      ].join("\n"),
      "lib/bad.test.ts": [
        'import { File, Paths } from "expo-file-system";',
        "export const f = new File(Paths.cache) as unknown as { exists: boolean };",
      ].join("\n"),
      "lib/test/fixture.ts": [
        'import { Directory, Paths } from "expo-file-system";',
        "export const d = new Directory(Paths.cache) as never;",
      ].join("\n"),
    });
    const result = findExpoFileSystemCasts(root);
    expect(result.violations).toEqual([]);
    expect(result.scannedFiles).toBe(2);
  });

  it("the repository production code has no Expo file-system casts", () => {
    const result = findExpoFileSystemCasts(REPO_ROOT);
    expect(result.scannedFiles).toBeGreaterThan(100);
    expect(formatExpoFsCastViolations(result.violations)).toEqual([]);
  }, process.env.GITHUB_ACTIONS === "true" ? 30000 : 5000);
});
