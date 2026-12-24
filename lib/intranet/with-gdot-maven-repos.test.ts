import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import withGdotMavenRepos, {
  JITPACK_REPO,
  LOCAL_VENDOR_M2_RELATIVE,
  MAVEN_REPOS_END_MARKER,
  MAVEN_REPOS_MARKER,
  SIGNAL_MAVEN_REPO,
  VENDOR_M2_ENV,
  buildMavenReposBlock,
  patchProjectBuildGradle,
} from "../../plugins/with-gdot-maven-repos.js";
import { DETOX_MAVEN_MARKER, patchProjectBuildGradle as patchDetox } from "../../plugins/with-gdot-detox.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** Isolated fixture mimicking the Expo SDK 58 root android/build.gradle template. */
function fixture(opts: { jitpack?: boolean; indent?: string; detox?: boolean } = {}) {
  const indent = opts.indent ?? "  ";
  const inner = indent + indent;
  const lines = [
    "// Top-level build file where you can add configuration options common to all sub-projects/modules.",
    "",
    "buildscript {",
    indent + "repositories {",
    inner + "google()",
    inner + "mavenCentral()",
    indent + "}",
    "}",
    "",
    "allprojects {",
    indent + "repositories {",
  ];
  if (opts.detox) {
    lines.push(inner + DETOX_MAVEN_MARKER, inner + 'maven { url "$rootDir/../node_modules/detox/Detox-android" }');
  }
  lines.push(inner + "google()", inner + "mavenCentral()");
  if (opts.jitpack) lines.push(inner + "maven { url '" + JITPACK_REPO + "' }");
  lines.push(indent + "}", "}", "", 'apply plugin: "expo-root-project"', "");
  return lines.join("\n");
}

function count(haystack: string, needle: string) {
  return haystack.split(needle).length - 1;
}

/** Extract the injected GDOT block from a patched file. */
function block(src: string) {
  const start = src.indexOf(MAVEN_REPOS_MARKER);
  const end = src.indexOf(MAVEN_REPOS_END_MARKER);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end + MAVEN_REPOS_END_MARKER.length);
}

/** Extract the allprojects { repositories { ... } } region (brace matched). */
function allprojectsRepositories(src: string) {
  const ap = src.indexOf("allprojects");
  expect(ap).toBeGreaterThanOrEqual(0);
  const repos = src.indexOf("repositories", ap);
  const open = src.indexOf("{", repos);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    if (src[i] === "}") {
      depth--;
      if (depth === 0) return src.slice(open, i + 1);
    }
  }
  throw new Error("unbalanced braces in fixture");
}

describe("plugins/with-gdot-maven-repos", () => {
  it("exports a config plugin function", () => {
    expect(typeof withGdotMavenRepos).toBe("function");
  });

  it("injects the marked block inside allprojects.repositories", () => {
    const out = patchProjectBuildGradle(fixture());
    const region = allprojectsRepositories(out);
    expect(region).toContain(MAVEN_REPOS_MARKER);
    expect(region).toContain(MAVEN_REPOS_END_MARKER);
    // buildscript repositories must stay untouched
    const buildscript = out.slice(out.indexOf("buildscript"), out.indexOf("allprojects"));
    expect(buildscript).not.toContain(MAVEN_REPOS_MARKER);
    expect(buildscript).not.toContain(SIGNAL_MAVEN_REPO);
  });

  it("includes Signal's Maven repository and both vendor-m2 sources", () => {
    const b = block(patchProjectBuildGradle(fixture()));
    expect(b).toContain("maven { url '" + SIGNAL_MAVEN_REPO + "' }");
    expect(b).toContain("System.getenv('" + VENDOR_M2_ENV + "')");
    expect(b).toContain("'" + LOCAL_VENDOR_M2_RELATIVE + "'");
  });

  it("guards the env vendor-m2 with null/blank and isDirectory checks", () => {
    const b = block(patchProjectBuildGradle(fixture()));
    const envIdx = b.indexOf("def envVendorM2");
    const localIdx = b.indexOf("def localVendorM2");
    const envPart = b.slice(envIdx, localIdx);
    expect(envPart).toContain("envVendorM2 != null");
    expect(envPart).toContain("!envVendorM2.trim().isEmpty()");
    expect(envPart).toContain("if (envDir.isDirectory())");
    expect(envPart).toContain("maven { url uri(envDir) }");
    // the maven declaration for the env dir must be nested inside the isDirectory guard
    const guard = envPart.indexOf("if (envDir.isDirectory())");
    const use = envPart.indexOf("maven { url uri(envDir) }");
    expect(use).toBeGreaterThan(guard);
  });

  it("guards the local vendor-m2 with an isDirectory check", () => {
    const b = block(patchProjectBuildGradle(fixture()));
    const localPart = b.slice(b.indexOf("def localVendorM2"));
    expect(localPart).toContain("if (localVendorM2.isDirectory())");
    expect(localPart.indexOf("maven { url uri(localVendorM2) }")).toBeGreaterThan(
      localPart.indexOf("if (localVendorM2.isDirectory())"),
    );
  });

  it("adds JitPack when the file does not already declare it", () => {
    const out = patchProjectBuildGradle(fixture({ jitpack: false }));
    expect(count(out, "jitpack.io")).toBe(1);
    expect(block(out)).toContain(JITPACK_REPO);
  });

  it("does not duplicate JitPack when the template already declares it", () => {
    const out = patchProjectBuildGradle(fixture({ jitpack: true }));
    expect(count(out, "jitpack.io")).toBe(1);
    expect(block(out)).not.toContain("jitpack.io");
  });

  it("keeps google() and mavenCentral() and preserves the rest of the file", () => {
    const base = fixture({ jitpack: true });
    const out = patchProjectBuildGradle(base);
    expect(count(out, "google()")).toBe(count(base, "google()"));
    expect(count(out, "mavenCentral()")).toBe(count(base, "mavenCentral()"));
    const stripped = out.replace(/\n[ \t]*\/\/ GDOT_MAVEN_REPOS\n[\s\S]*?\/\/ GDOT_MAVEN_REPOS_END/, "");
    expect(stripped).toBe(base);
  });

  it("is idempotent (running twice produces identical output)", () => {
    for (const opts of [{}, { jitpack: true }, { detox: true }, { indent: "    " }]) {
      const once = patchProjectBuildGradle(fixture(opts));
      expect(patchProjectBuildGradle(once)).toBe(once);
      expect(patchProjectBuildGradle(patchProjectBuildGradle(once))).toBe(once);
      expect(count(once, MAVEN_REPOS_MARKER + "\n")).toBe(1);
      expect(count(once, SIGNAL_MAVEN_REPO)).toBe(1);
    }
  });

  it("handles 4-space indentation and keeps the block aligned with sibling entries", () => {
    const out = patchProjectBuildGradle(fixture({ indent: "    " }));
    expect(out).toContain("\n        " + MAVEN_REPOS_MARKER + "\n");
  });

  it("does not duplicate the Detox repo owned by with-gdot-detox, in either plugin order", () => {
    const detoxFirst = patchProjectBuildGradle(patchDetox(fixture()));
    const mavenFirst = patchDetox(patchProjectBuildGradle(fixture()));
    for (const out of [detoxFirst, mavenFirst]) {
      expect(count(out, "node_modules/detox/Detox-android")).toBe(1);
      expect(count(out, DETOX_MAVEN_MARKER)).toBe(1);
      expect(count(out, SIGNAL_MAVEN_REPO)).toBe(1);
    }
    expect(block(detoxFirst)).not.toContain("detox");
  });

  it("throws loudly when the allprojects anchor is missing", () => {
    expect(() => patchProjectBuildGradle("buildscript {\n  repositories {\n    google()\n  }\n}\n")).toThrow(
      /allprojects/,
    );
  });

  it("throws when allprojects exists but has no repositories block", () => {
    expect(() => patchProjectBuildGradle("allprojects {\n}\n")).toThrow(/refusing to skip/);
  });

  it("throws on non-string input", () => {
    expect(() => patchProjectBuildGradle(undefined as unknown as string)).toThrow(/string/);
  });

  it("buildMavenReposBlock is balanced in braces", () => {
    const b = buildMavenReposBlock("");
    expect(count(b, "{")).toBe(count(b, "}"));
  });

  it("is registered in app.json after with-gdot-detox", () => {
    const appJson = JSON.parse(readFileSync(path.join(repoRoot, "app.json"), "utf8"));
    const plugins: unknown[] = appJson.expo.plugins;
    const names = plugins.map((p) => (Array.isArray(p) ? p[0] : p));
    expect(names).toContain("./plugins/with-gdot-maven-repos");
    expect(count(names.join("|"), "./plugins/with-gdot-maven-repos")).toBe(1);
  });
});
