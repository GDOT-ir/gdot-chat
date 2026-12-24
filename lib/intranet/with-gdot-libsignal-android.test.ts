import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import withGdotLibsignalAndroid, {
  DESUGAR_DEP_MARKER_END,
  DESUGAR_DEP_MARKER_START,
  DESUGAR_JDK_LIBS,
  DESUGAR_MARKER_END,
  DESUGAR_MARKER_START,
  JNI_LIB_EXCLUDES,
  PACKAGING_MARKER_END,
  PACKAGING_MARKER_START,
  RESOURCE_EXCLUDES,
  patchAppBuildGradle,
} from "../../plugins/with-gdot-libsignal-android.js";
import { applyAppBuildGradle as patchReleaseHardening } from "../../plugins/with-gdot-release-hardening.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

type FixtureOpts = {
  compileOptions?: "none" | "enabled-missing" | "enabled-true";
  packaging?: "packagingOptions" | "packaging" | "none";
  packagingChildren?: boolean;
  desugarDep?: boolean;
  detox?: boolean;
  indent?: string;
};

/**
 * Isolated fixture mimicking the Expo SDK 58 / RN 0.88 android/app/build.gradle template
 * after the other GDOT plugins have run (release signing block, flavors, ABI splits, Detox).
 */
function fixture(opts: FixtureOpts = {}) {
  const u = opts.indent ?? "    ";
  const i1 = u;
  const i2 = u + u;
  const i3 = u + u + u;
  const lines: string[] = [
    'apply plugin: "com.android.application"',
    'apply plugin: "org.jetbrains.kotlin.android"',
    'apply plugin: "com.facebook.react"',
    "",
    "react {",
    i1 + "autolinkLibrariesWithApp()",
    "}",
    "",
    "android {",
    i1 + "ndkVersion rootProject.ext.ndkVersion",
    i1 + "buildToolsVersion rootProject.ext.buildToolsVersion",
    i1 + "compileSdk rootProject.ext.compileSdkVersion",
    "",
    i1 + "namespace 'com.example.fixture'",
    i1 + "defaultConfig {",
    i2 + "applicationId 'com.example.fixture'",
    i2 + "minSdkVersion rootProject.ext.minSdkVersion",
    i1 + "}",
    i1 + "// GDOT_DISTRIBUTION_FLAVORS (SEC-07)",
    i1 + "productFlavors {",
    i2 + "intranet { dimension 'distribution' }",
    i2 + "play { dimension 'distribution' }",
    i1 + "}",
  ];
  if (opts.compileOptions === "enabled-missing") {
    lines.push(i1 + "compileOptions {", i2 + "sourceCompatibility JavaVersion.VERSION_17", i1 + "}");
  } else if (opts.compileOptions === "enabled-true") {
    lines.push(i1 + "compileOptions {", i2 + "coreLibraryDesugaringEnabled true", i1 + "}");
  }
  lines.push(
    i1 + "buildTypes {",
    i2 + "debug {",
    i3 + "signingConfig signingConfigs.debug",
    i2 + "}",
    i2 + "release {",
    i3 + "minifyEnabled true",
    i2 + "}",
    i1 + "}",
  );
  const packaging = opts.packaging ?? "packagingOptions";
  if (packaging !== "none") {
    lines.push(i1 + packaging + " {");
    if (opts.packagingChildren !== false) {
      lines.push(
        i2 + "jniLibs {",
        i3 + "def enableLegacyPackaging = findProperty('expo.useLegacyPackaging') ?: 'false'",
        i3 + "useLegacyPackaging enableLegacyPackaging.toBoolean()",
        i2 + "}",
      );
    }
    lines.push(i1 + "}");
  }
  lines.push(
    i1 + "androidResources {",
    i2 + "ignoreAssetsPattern '!.svn:!.git'",
    i1 + "}",
    "}",
    "",
    "// >>> GDOT_RELEASE_HARDENING_ABI_START",
    "android {",
    i1 + "splits {",
    i2 + "abi {",
    i3 + "universalApk true",
    i2 + "}",
    i1 + "}",
    "}",
    "// <<< GDOT_RELEASE_HARDENING_ABI_END",
    "",
    "dependencies {",
    i1 + 'implementation("com.facebook.react:react-android")',
    i1 + 'implementation("com.facebook.react:hermes-android")',
  );
  if (opts.desugarDep) lines.push(i1 + 'coreLibraryDesugaring("' + DESUGAR_JDK_LIBS + '")');
  lines.push("}", "");
  if (opts.detox) {
    lines.push(
      "// GDOT_DETOX_ANDROID_TEST",
      "android {",
      i1 + "defaultConfig {",
      i2 + "testInstrumentationRunner 'androidx.test.runner.AndroidJUnitRunner'",
      i1 + "}",
      "}",
      "",
      "dependencies {",
      i1 + "androidTestImplementation('com.wix:detox:+')",
      "}",
      "",
    );
  }
  return lines.join("\n");
}

function count(haystack: string, needle: string) {
  return haystack.split(needle).length - 1;
}

/** Body of the first line-starting "<name> {" block at/after from (brace matched). */
function blockBody(src: string, name: string, from = 0) {
  const re = new RegExp("(^|\\n)[ \\t]*" + name + "\\s*\\{", "g");
  re.lastIndex = from;
  const m = re.exec(src);
  if (!m) throw new Error("block not found: " + name);
  const open = src.indexOf("{", m.index + m[0].length - 1);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    if (src[i] === "}") {
      depth--;
      if (depth === 0) return { body: src.slice(open + 1, i), start: m.index, end: i };
    }
  }
  throw new Error("unbalanced: " + name);
}

function stripGdotBlocks(src: string) {
  return src.replace(/\n[ \t]*\/\/ >>> GDOT_LIBSIGNAL_[A-Z_]+\n[\s\S]*?\/\/ <<< GDOT_LIBSIGNAL_[A-Z_]+/g, "");
}

describe("plugins/with-gdot-libsignal-android", () => {
  it("exports a config plugin function", () => {
    expect(typeof withGdotLibsignalAndroid).toBe("function");
  });

  it("adds compileOptions { coreLibraryDesugaringEnabled true } inside the main android block when missing", () => {
    const out = patchAppBuildGradle(fixture());
    const android = blockBody(out, "android");
    expect(android.body).toContain(DESUGAR_MARKER_START);
    expect(android.body).toContain(DESUGAR_MARKER_END);
    const co = blockBody(android.body, "compileOptions");
    expect(co.body).toContain("coreLibraryDesugaringEnabled true");
    const abi = out.slice(out.indexOf("GDOT_RELEASE_HARDENING_ABI_START"));
    expect(abi).not.toContain("coreLibraryDesugaringEnabled");
  });

  it("merges the flag into an existing compileOptions block instead of adding a second one", () => {
    const out = patchAppBuildGradle(fixture({ compileOptions: "enabled-missing" }));
    expect(count(out, "compileOptions {")).toBe(1);
    const co = blockBody(out, "compileOptions");
    expect(co.body).toContain("sourceCompatibility JavaVersion.VERSION_17");
    expect(co.body).toContain("coreLibraryDesugaringEnabled true");
  });

  it("does not duplicate the flag when compileOptions already enables desugaring", () => {
    const out = patchAppBuildGradle(fixture({ compileOptions: "enabled-true" }));
    expect(count(out, "coreLibraryDesugaringEnabled")).toBe(1);
    expect(out).not.toContain(DESUGAR_MARKER_START);
  });

  it("throws when coreLibraryDesugaringEnabled is explicitly false", () => {
    const src = fixture().replace("    namespace", "    compileOptions {\n        coreLibraryDesugaringEnabled false\n    }\n    namespace");
    expect(src).toContain("coreLibraryDesugaringEnabled false");
    expect(() => patchAppBuildGradle(src)).toThrow(/disables coreLibraryDesugaringEnabled/);
  });

  it("adds the desugar_jdk_libs 2.1.5 dependency inside the first dependencies block", () => {
    const out = patchAppBuildGradle(fixture({ detox: true }));
    const deps = blockBody(out, "dependencies");
    expect(deps.body).toContain(DESUGAR_DEP_MARKER_START);
    expect(deps.body).toContain(DESUGAR_DEP_MARKER_END);
    expect(deps.body).toContain('coreLibraryDesugaring("' + DESUGAR_JDK_LIBS + '")');
    expect(DESUGAR_JDK_LIBS).toBe("com.android.tools:desugar_jdk_libs:2.1.5");
    const detoxDeps = out.slice(out.indexOf("GDOT_DETOX_ANDROID_TEST"));
    expect(detoxDeps).not.toContain("coreLibraryDesugaring");
  });

  it("does not duplicate an existing desugar_jdk_libs dependency", () => {
    const out = patchAppBuildGradle(fixture({ desugarDep: true }));
    expect(count(out, "desugar_jdk_libs")).toBe(1);
    expect(out).not.toContain(DESUGAR_DEP_MARKER_START);
  });

  it("merges packaging excludes into the existing packagingOptions block", () => {
    const out = patchAppBuildGradle(fixture());
    expect(count(out, "packagingOptions {")).toBe(1);
    const pk = blockBody(out, "packagingOptions");
    expect(pk.body).toContain(PACKAGING_MARKER_START);
    expect(pk.body).toContain(PACKAGING_MARKER_END);
    expect(pk.body).toContain("useLegacyPackaging enableLegacyPackaging.toBoolean()");
  });

  it("supports the newer 'packaging {' DSL name", () => {
    const out = patchAppBuildGradle(fixture({ packaging: "packaging" }));
    expect(count(out, "packagingOptions {")).toBe(0);
    const pk = blockBody(out, "packaging");
    expect(pk.body).toContain(PACKAGING_MARKER_START);
    expect(pk.body).toContain('"**/libsignal_jni_testing.so"');
  });

  it("handles a packagingOptions block without a jniLibs child", () => {
    const out = patchAppBuildGradle(fixture({ packagingChildren: false }));
    const pk = blockBody(out, "packagingOptions").body;
    expect(blockBody(pk, "jniLibs").body).toContain('"**/libsignal_jni_testing.so"');
    expect(blockBody(pk, "resources").body).toContain('"**/*.dylib"');
    expect(patchAppBuildGradle(out)).toBe(out);
  });

  it("creates a packagingOptions block inside android when the template has none", () => {
    const out = patchAppBuildGradle(fixture({ packaging: "none" }));
    const android = blockBody(out, "android");
    const pk = blockBody(android.body, "packagingOptions");
    expect(pk.body).toContain('excludes += ["**/libsignal_jni_testing.so"]');
    expect(pk.body).toContain("**/*.dylib");
  });

  it("excludes libsignal_jni_testing.so from jniLibs", () => {
    expect(JNI_LIB_EXCLUDES).toEqual(["**/libsignal_jni_testing.so"]);
    const pk = blockBody(patchAppBuildGradle(fixture()), "packagingOptions").body;
    expect(blockBody(pk, "jniLibs").body).toContain('"**/libsignal_jni_testing.so"');
  });

  it("excludes every desktop JNI resource shipped in libsignal-client via resources excludes", () => {
    const pk = blockBody(patchAppBuildGradle(fixture()), "packagingOptions").body;
    const res = blockBody(pk, "resources").body;
    for (const p of [
      "**/*.dylib",
      "**/*.dll",
      "libsignal_jni_aarch64.dylib",
      "libsignal_jni_amd64.dylib",
      "libsignal_jni_amd64.so",
      "libsignal_jni_testing_aarch64.dylib",
      "libsignal_jni_testing_amd64.dylib",
      "libsignal_jni_testing_amd64.so",
      "signal_jni_amd64.dll",
      "signal_jni_testing_amd64.dll",
    ]) {
      expect(RESOURCE_EXCLUDES).toContain(p);
      expect(res).toContain('"' + p + '"');
    }
  });

  it("never excludes the real Android libsignal_jni.so", () => {
    const pk = blockBody(patchAppBuildGradle(fixture()), "packagingOptions").body;
    const patterns = [...pk.matchAll(/"([^"]+)"/g)].map((mm) => mm[1]).filter((p) => p !== "false");
    const globToRe = (g: string) =>
      new RegExp(
        "^" +
          g
            .replace(/[.+^${}()|[\]\\]/g, "\\$&")
            .replace(/\*/g, "[^/]*")
            .replace(/\[\^\/\]\*\[\^\/\]\*\//g, "(?:.*/)?") +
          "$",
      );
    for (const p of patterns) {
      for (const abi of ["arm64-v8a", "armeabi-v7a", "x86", "x86_64"]) {
        expect(globToRe(p).test("lib/" + abi + "/libsignal_jni.so"), p).toBe(false);
      }
      expect(globToRe(p).test("libsignal_jni.so"), p).toBe(false);
    }
    expect(patterns).not.toContain("**/libsignal_jni*.so");
    // sanity: the matcher does catch the testing library
    expect(patterns.some((p) => globToRe(p).test("lib/arm64-v8a/libsignal_jni_testing.so"))).toBe(true);
    expect(patterns.some((p) => globToRe(p).test("libsignal_jni_amd64.so"))).toBe(true);
  });

  it("preserves everything outside the injected blocks", () => {
    const variants: FixtureOpts[] = [{}, { detox: true }, { packaging: "none" }, { compileOptions: "enabled-missing" }];
    for (const opts of variants) {
      const base = fixture(opts);
      expect(stripGdotBlocks(patchAppBuildGradle(base))).toBe(base);
    }
  });

  it("is idempotent for every fixture variant", () => {
    const variants: FixtureOpts[] = [
      {},
      { detox: true },
      { packaging: "packaging" },
      { packaging: "none" },
      { packagingChildren: false },
      { compileOptions: "enabled-missing" },
      { compileOptions: "enabled-true" },
      { desugarDep: true },
      { indent: "  " },
    ];
    for (const opts of variants) {
      const once = patchAppBuildGradle(fixture(opts));
      expect(patchAppBuildGradle(once)).toBe(once);
      expect(patchAppBuildGradle(patchAppBuildGradle(once))).toBe(once);
      expect(count(once, PACKAGING_MARKER_START)).toBe(1);
      expect(count(once, "coreLibraryDesugaringEnabled true")).toBe(1);
      expect(count(once, "desugar_jdk_libs")).toBe(1);
      expect(count(once, '"**/libsignal_jni_testing.so"')).toBe(1);
    }
  });

  it("keeps 2-space indentation aligned with sibling entries", () => {
    const out = patchAppBuildGradle(fixture({ indent: "  " }));
    expect(out).toContain("\n  " + DESUGAR_MARKER_START + "\n");
    expect(out).toContain("\n    " + PACKAGING_MARKER_START + "\n");
  });

  it("is stable regardless of release-hardening plugin order", () => {
    const a = patchAppBuildGradle(patchReleaseHardening(fixture()));
    const b = patchReleaseHardening(patchAppBuildGradle(fixture()));
    for (const out of [a, b]) {
      expect(count(out, "GDOT_RELEASE_HARDENING_ABI_START")).toBe(1);
      expect(count(out, PACKAGING_MARKER_START)).toBe(1);
      expect(count(out, "coreLibraryDesugaringEnabled true")).toBe(1);
      expect(patchAppBuildGradle(out)).toBe(out);
    }
  });

  it("re-injects cleanly after a marker block was partially edited by hand", () => {
    const once = patchAppBuildGradle(fixture());
    const tampered = once.replace('    coreLibraryDesugaring("' + DESUGAR_JDK_LIBS + '")\n', "");
    const fixed = patchAppBuildGradle(tampered);
    expect(fixed).toBe(once);
  });

  it("throws loudly when there is no android block", () => {
    expect(() => patchAppBuildGradle('dependencies {\n    implementation("x")\n}\n')).toThrow(/android \{/);
  });

  it("throws loudly when there is no dependencies block", () => {
    expect(() => patchAppBuildGradle("android {\n    namespace 'x'\n}\n")).toThrow(/dependencies \{/);
  });

  it("throws on a dangling start marker", () => {
    expect(() => patchAppBuildGradle(fixture() + "\n" + PACKAGING_MARKER_START + "\n")).toThrow(/without/);
  });

  it("throws on non-string input", () => {
    expect(() => patchAppBuildGradle(undefined as unknown as string)).toThrow(/string/);
  });

  it("produces balanced braces and matched markers", () => {
    const out = patchAppBuildGradle(fixture({ detox: true }));
    expect(count(out, "{")).toBe(count(out, "}"));
    for (const [s, e] of [
      [DESUGAR_MARKER_START, DESUGAR_MARKER_END],
      [DESUGAR_DEP_MARKER_START, DESUGAR_DEP_MARKER_END],
      [PACKAGING_MARKER_START, PACKAGING_MARKER_END],
    ]) {
      expect(count(out, s)).toBe(1);
      expect(count(out, e)).toBe(1);
    }
  });

  it("is registered in app.json exactly once, after with-gdot-maven-repos", () => {
    const appJson = JSON.parse(readFileSync(path.join(repoRoot, "app.json"), "utf8"));
    const plugins: unknown[] = appJson.expo.plugins;
    const names = plugins.map((p) => (Array.isArray(p) ? p[0] : p));
    expect(names.filter((n) => n === "./plugins/with-gdot-libsignal-android")).toHaveLength(1);
    expect(names.indexOf("./plugins/with-gdot-libsignal-android")).toBeGreaterThan(
      names.indexOf("./plugins/with-gdot-maven-repos"),
    );
  });
});
