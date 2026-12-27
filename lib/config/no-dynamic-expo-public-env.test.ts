/**
 * Static guard: EXPO_PUBLIC_* values must be read with direct dot access.
 *
 * Expo's bundler (babel-preset-expo) only replaces literal member expressions such as
 * `process.env.EXPO_PUBLIC_API_URL` with the build-time value when producing a release bundle.
 * Computed access (`process.env["EXPO_PUBLIC_API_URL"]`, `process.env[name]`), destructuring
 * (`const { EXPO_PUBLIC_API_URL } = process.env`), and reading through an alias of `process.env`
 * are left as runtime lookups, so the value is undefined in the built app even though it works in
 * dev / tests. This guard fails when client runtime source uses any of those forms.
 */
import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const SCAN_DIRS = ["app", "components", "lib", "stores", "hooks", "constants"];

function isTestFile(name: string): boolean {
  return /\.(test|spec)\.[cm]?[jt]sx?$/.test(name);
}

function walk(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === "__tests__" || ent.name === "node_modules") continue;
      walk(full, out);
    } else if (/\.[cm]?[jt]sx?$/.test(ent.name) && !isTestFile(ent.name)) {
      out.push(full);
    }
  }
  return out;
}

/** Removes comments so commented-out examples and doc comments do not count. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

export type EnvAccessViolation = { kind: string; snippet: string };

const ENV_OBJECT = 'process\\s*(?:\\?\\.\\s*)?(?:\\.\\s*env\\b|\\[\\s*["\\x27\\x60]env["\\x27\\x60]\\s*\\])';

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Local names bound to `process.env` (aliasing defeats static inlining too). */
function findEnvAliases(src: string): string[] {
  const aliases = new Set<string>();
  const declRe = new RegExp(
    String.raw`\b(?:const|let|var)\s+(?:([A-Za-z_$][\w$]*)|\{([^}]*)\})\s*(?::[^=;]+)?=\s*` + ENV_OBJECT + String.raw`\s*(?:[;,)\n]|$)`,
    "g",
  );
  for (const m of src.matchAll(declRe)) {
    if (m[1]) {
      aliases.add(m[1]);
    } else if (m[2]) {
      // const { env } = process;  /  const { env: e } = process;
      for (const part of m[2].split(",")) {
        const mm = part.trim().match(/^env\s*(?::\s*([A-Za-z_$][\w$]*))?$/);
        if (mm) aliases.add(mm[1] ?? "env");
      }
    }
  }
  // const { env } = process;
  const procDestructRe = /\b(?:const|let|var)\s+\{([^}]*)\}\s*=\s*process\s*(?:[;,)\n]|$)/g;
  for (const m of src.matchAll(procDestructRe)) {
    for (const part of m[1]!.split(",")) {
      const mm = part.trim().match(/^env\s*(?::\s*([A-Za-z_$][\w$]*))?$/);
      if (mm) aliases.add(mm[1] ?? "env");
    }
  }
  return [...aliases];
}

/**
 * Returns every non-inlineable access to an EXPO_PUBLIC_* variable in the given source.
 */
export function findDynamicExpoPublicEnvAccess(source: string): EnvAccessViolation[] {
  const src = stripComments(source);
  const out: EnvAccessViolation[] = [];
  const aliases = findEnvAliases(src);
  const targets = [ENV_OBJECT, ...aliases.map((a) => String.raw`(?<![\w$.])` + escapeRe(a))];

  for (const target of targets) {
    // Computed access: obj["EXPO_PUBLIC_X"], obj['EXPO_PUBLIC_X'], obj[`EXPO_PUBLIC_X`], obj[name].
    const bracketRe = new RegExp(target + String.raw`\s*(?:\?\.\s*)?\[\s*([^\]]*)\]`, "g");
    for (const m of src.matchAll(bracketRe)) {
      const key = m[1]!.trim();
      const literal = key.match(/^(["'`])([\s\S]*)\1$/);
      if (literal) {
        const value = literal[2]!;
        const dynamicTemplate = literal[1] === "`" && value.includes("${");
        if (value.includes("EXPO_PUBLIC_") || dynamicTemplate) {
          out.push({ kind: "computed-literal-key", snippet: m[0].trim() });
        }
      } else if (target === ENV_OBJECT || /EXPO_PUBLIC_/.test(src)) {
        // process.env[name] is never inlined; on an alias, only flag when the file deals with EXPO_PUBLIC_*.
        out.push({ kind: "computed-dynamic-key", snippet: m[0].trim() });
      }
    }

    // Destructuring: const { EXPO_PUBLIC_X } = process.env;  (also renamed / nested-free patterns)
    const destructRe = new RegExp(String.raw`\{([^{}]*)\}\s*=\s*` + target + String.raw`(?![\w$])`, "g");
    for (const m of src.matchAll(destructRe)) {
      if (/\bEXPO_PUBLIC_/.test(m[1]!)) out.push({ kind: "destructuring", snippet: m[0].trim() });
    }
  }

  // Aliased dot access: const env = process.env; env.EXPO_PUBLIC_X;
  for (const a of aliases) {
    const aliasDotRe = new RegExp(String.raw`(?<![\w$.])` + escapeRe(a) + String.raw`\s*(?:\?\.|\.)\s*EXPO_PUBLIC_[A-Z0-9_]*`, "g");
    for (const m of src.matchAll(aliasDotRe)) out.push({ kind: "alias-dot-access", snippet: m[0].trim() });
  }

  return out;
}

describe("EXPO_PUBLIC_* env vars are read with direct dot access (release bundle inlining)", () => {
  const files = SCAN_DIRS.flatMap((d) => walk(path.join(REPO_ROOT, d)));

  it("scans the app source", () => {
    expect(files.length).toBeGreaterThan(50);
  });

  it("finds no dynamic/destructured/aliased EXPO_PUBLIC_* access in client runtime source", () => {
    const offenders = files
      .map((f) => ({ file: path.relative(REPO_ROOT, f), hits: findDynamicExpoPublicEnvAccess(fs.readFileSync(f, "utf8")) }))
      .filter((x) => x.hits.length > 0);
    expect(offenders).toEqual([]);
  });

  describe("scanner", () => {
    it("allows direct dot access", () => {
      expect(findDynamicExpoPublicEnvAccess("const u = process.env.EXPO_PUBLIC_API_URL;")).toEqual([]);
      expect(findDynamicExpoPublicEnvAccess("const d = process.env?.EXPO_PUBLIC_CRASH_TELEMETRY_DSN;")).toEqual([]);
      expect(findDynamicExpoPublicEnvAccess("const e = { EXPO_PUBLIC_API_URL: process.env.EXPO_PUBLIC_API_URL };")).toEqual([]);
      expect(findDynamicExpoPublicEnvAccess("if (typeof process !== \"undefined\" && process.env.EXPO_PUBLIC_X) {}")).toEqual([]);
    });

    it("ignores comments", () => {
      expect(findDynamicExpoPublicEnvAccess('// process.env["EXPO_PUBLIC_API_URL"]')).toEqual([]);
      expect(findDynamicExpoPublicEnvAccess('/** Read via process.env.EXPO_PUBLIC_X, never const { EXPO_PUBLIC_X } = process.env */')).toEqual([]);
    });

    it("catches bracket access with a literal key", () => {
      expect(findDynamicExpoPublicEnvAccess('process.env["EXPO_PUBLIC_API_URL"]')).toHaveLength(1);
      expect(findDynamicExpoPublicEnvAccess("process.env['EXPO_PUBLIC_API_URL']")).toHaveLength(1);
      expect(findDynamicExpoPublicEnvAccess("process.env[`EXPO_PUBLIC_API_URL`]")).toHaveLength(1);
      expect(findDynamicExpoPublicEnvAccess('process.env?.[ "EXPO_PUBLIC_API_URL" ]')).toHaveLength(1);
      expect(findDynamicExpoPublicEnvAccess('process["env"]["EXPO_PUBLIC_API_URL"]')).toHaveLength(1);
    });

    it("catches computed access through a variable key", () => {
      expect(
        findDynamicExpoPublicEnvAccess('function readEnv(name: string) { return process.env[name]; }\nreadEnv("EXPO_PUBLIC_API_URL");'),
      ).toHaveLength(1);
      expect(findDynamicExpoPublicEnvAccess("const k = `EXPO_PUBLIC_${suffix}`; process.env[k];").length).toBeGreaterThanOrEqual(1);
    });

    it("catches destructuring from process.env", () => {
      expect(findDynamicExpoPublicEnvAccess("const { EXPO_PUBLIC_API_URL } = process.env;")).toHaveLength(1);
      expect(findDynamicExpoPublicEnvAccess("const { EXPO_PUBLIC_API_URL: url, NODE_ENV } = process.env;")).toHaveLength(1);
      expect(findDynamicExpoPublicEnvAccess("let {\n  EXPO_PUBLIC_KT_PUBLIC_KEY,\n} = process.env;")).toHaveLength(1);
      expect(findDynamicExpoPublicEnvAccess("const { NODE_ENV } = process.env;")).toEqual([]);
    });

    it("catches reads through an alias of process.env", () => {
      expect(findDynamicExpoPublicEnvAccess("const env = process.env;\nconst u = env.EXPO_PUBLIC_API_URL;")).toHaveLength(1);
      expect(findDynamicExpoPublicEnvAccess('const env = process.env;\nconst u = env["EXPO_PUBLIC_API_URL"];')).toHaveLength(1);
      expect(findDynamicExpoPublicEnvAccess("const { env } = process;\nconst u = env.EXPO_PUBLIC_API_URL;")).toHaveLength(1);
      expect(findDynamicExpoPublicEnvAccess("const env = process.env;\nconst { EXPO_PUBLIC_API_URL } = env;")).toHaveLength(1);
    });

    it("does not flag unrelated bracket access", () => {
      expect(findDynamicExpoPublicEnvAccess('const x = headers["EXPO_PUBLIC_API_URL"];')).toEqual([]);
      expect(findDynamicExpoPublicEnvAccess("const copy = { ...process.env };")).toEqual([]);
    });
  });
});
