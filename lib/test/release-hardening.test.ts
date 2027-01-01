import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

import { requireGeneratedPathOrSkipLocally } from "@/lib/test/ci-env-guard";

const REPO_ROOT = path.resolve(__dirname, "../..");
const PLUGIN_PATH = path.join(REPO_ROOT, "plugins/with-gdot-release-hardening.js");

type GradleProp = { type: string; key?: string; value?: string };
type XcodeCfg = { isa?: string; name?: string; buildSettings?: Record<string, string> };
type XcodeProject = { pbxXCBuildConfigurationSection(): Record<string, XcodeCfg | string> };
type PluginModule = {
  default: (config: unknown) => unknown;
  applyGradleProperties(items: GradleProp[]): GradleProp[];
  applyAppBuildGradle(src: string): string;
  applyProguardRules(src: string): string;
  applyXcodeReleaseFlags(project: XcodeProject): XcodeProject;
  IOS_RELEASE_FLAGS: Record<string, string>;
  PROGUARD_BLOCK_START: string;
  PROGUARD_BLOCK_END: string;
  ABI_BLOCK_START: string;
  ABI_BLOCK_END: string;
  TARGET_RELEASE_ABIS: string[];
};

let plugin: PluginModule;
beforeAll(async () => {
  const specifier: string = PLUGIN_PATH;
  plugin = (await import(/* @vite-ignore */ specifier)) as PluginModule;
});

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function extractPbxConfigBlock(pbxproj: string, configId: string): string {
  const marker = configId + " /* Release */ = {";
  const start = pbxproj.indexOf(marker);
  if (start === -1) throw new Error("Could not find Release XCBuildConfiguration block " + configId);
  const end = pbxproj.indexOf("name = Release;", start);
  if (end === -1) throw new Error("Could not find end of Release block " + configId);
  return pbxproj.slice(start, end + "name = Release;".length);
}

const REQUIRED_PROGUARD_RULES = [
  "-keep class org.signal.libsignal.** { *; }",
  "-keep interface org.signal.libsignal.** { *; }",
  "-keep enum org.signal.libsignal.** { *; }",
  "-keep class expo.modules.sqlite.** { *; }",
  "-keep class net.sqlcipher.** { *; }",
  "-keep class net.zetetic.** { *; }",
  "-keep @expo.modules.core.interfaces.DoNotStrip class *",
  "-keep class expo.modules.kotlin.** { *; }",
  "-keep class * extends expo.modules.kotlin.modules.Module",
  "-keep class * extends expo.modules.kotlin.views.ExpoView",
  "-keep class com.facebook.jni.** { *; }",
  "-keep class com.facebook.react.turbomodule.** { *; }",
  "-keep class com.swmansion.reanimated.** { *; }",
  "-keep class com.margelo.nitro.** { *; }",
  "-keep class expo.modules.gdotlibsignal.** { *; }",
  "-keep class expo.modules.gdotmesh.** { *; }",
  "-keep class expo.modules.gdottlspinning.** { *; }",
  "-keep class expo.modules.gdotbackgroundsync.** { *; }",
  "-keep class expo.modules.gdotapkupdater.** { *; }",
  "-keep class expo.modules.gdotencryptedmedia.** { *; }",
  "-keep class expo.modules.gdothardwarekeys.** { *; }",
  "-keep class com.gdotchat.app.MainActivity { *; }",
  "-keep class com.gdotchat.app.MainApplication { *; }",
  "native <methods>;",
  "-keepattributes SourceFile,LineNumberTable",
];

const REQUIRED_IOS_FLAGS = [
  "DEAD_CODE_STRIPPING = YES;",
  'DEBUG_INFORMATION_FORMAT = "dwarf-with-dsym";',
  "DEPLOYMENT_POSTPROCESSING = YES;",
  "STRIP_INSTALLED_PRODUCT = YES;",
  'STRIP_STYLE = "all";',
  "SWIFT_COMPILATION_MODE = wholemodule;",
  'SWIFT_OPTIMIZATION_LEVEL = "-O";',
];

// Synthetic fixture resembling a fresh "expo prebuild" android/app/build.gradle.
const FIXTURE_APP_BUILD_GRADLE = [
  "def enableMinifyInReleaseBuilds = (findProperty('android.enableMinifyInReleaseBuilds') ?: false).toBoolean()",
  "android {",
  "    buildTypes {",
  "        debug {",
  "            signingConfig signingConfigs.debug",
  "        }",
  "        release {",
  "            signingConfig signingConfigs.debug",
  "            def enableShrinkResources = findProperty('android.enableShrinkResourcesInReleaseBuilds') ?: 'false'",
  "            shrinkResources enableShrinkResources.toBoolean()",
  "            minifyEnabled enableMinifyInReleaseBuilds",
  '            proguardFiles getDefaultProguardFile("proguard-android.txt"), "proguard-rules.pro"',
  "        }",
  "    }",
  "}",
  "",
  "// Apply static values from " + String.fromCharCode(96) + "gradle.properties" + String.fromCharCode(96) + " to the " + String.fromCharCode(96) + "android.packagingOptions" + String.fromCharCode(96),
  '["pickFirsts", "excludes", "merges", "doNotStrip"].each { prop ->',
  "}",
  "",
].join("\n");

const FIXTURE_PROGUARD = [
  "# Add project specific ProGuard rules here.",
  "",
  "# react-native-reanimated",
  "-keep class com.swmansion.reanimated.** { *; }",
  "",
].join("\n");

function makeXcodeFixture(): { project: XcodeProject; section: Record<string, XcodeCfg | string> } {
  const section: Record<string, XcodeCfg | string> = {
    PROJ_DEBUG: { isa: "XCBuildConfiguration", name: "Debug", buildSettings: { SWIFT_OPTIMIZATION_LEVEL: '"-Onone"' } },
    PROJ_DEBUG_comment: "Debug",
    PROJ_RELEASE: { isa: "XCBuildConfiguration", name: "Release", buildSettings: { COPY_PHASE_STRIP: "YES" } },
    PROJ_RELEASE_comment: "Release",
    TARGET_RELEASE: { isa: "XCBuildConfiguration", name: "Release", buildSettings: { PRODUCT_NAME: '"GDOTChat"' } },
    TARGET_RELEASE_comment: "Release",
  };
  return { project: { pbxXCBuildConfigurationSection: () => section }, section };
}

describe("plugins/with-gdot-release-hardening.js transforms", () => {
  it("exports a default config plugin function", () => {
    expect(typeof plugin.default).toBe("function");
  });

  it("applyGradleProperties enables minify/shrink, replaces heap/metaspace, keeps other jvmargs, and is idempotent", () => {
    const input: GradleProp[] = [
      { type: "comment", value: "Project-wide Gradle settings." },
      { type: "property", key: "org.gradle.jvmargs", value: "-Xmx2048m -XX:MaxMetaspaceSize=512m -Dfile.encoding=UTF-8" },
      { type: "property", key: "android.enableMinifyInReleaseBuilds", value: "false" },
      { type: "property", key: "hermesEnabled", value: "true" },
    ];
    const snapshot = JSON.stringify(input);
    const once = plugin.applyGradleProperties(input);
    const twice = plugin.applyGradleProperties(once);
    expect(JSON.stringify(input)).toBe(snapshot); // input not mutated
    expect(twice).toEqual(once);
    const get = (k: string) => once.find((i) => i.type === "property" && i.key === k)?.value;
    expect(get("android.enableMinifyInReleaseBuilds")).toBe("true");
    expect(get("android.enableShrinkResourcesInReleaseBuilds")).toBe("true");
    expect(get("org.gradle.jvmargs")).toBe("-Xmx3072m -XX:MaxMetaspaceSize=768m -Dfile.encoding=UTF-8");
    expect(get("hermesEnabled")).toBe("true");
    expect(once.filter((i) => i.key === "android.enableMinifyInReleaseBuilds")).toHaveLength(1);
  });

  it("applyGradleProperties adds jvmargs when missing", () => {
    const out = plugin.applyGradleProperties([]);
    expect(out.find((i) => i.key === "org.gradle.jvmargs")?.value).toBe("-Xmx3072m -XX:MaxMetaspaceSize=768m");
  });

  it("applyAppBuildGradle wires minify, shrinkResources, optimize rules and the release-only ABI block idempotently", () => {
    const once = plugin.applyAppBuildGradle(FIXTURE_APP_BUILD_GRADLE);
    const twice = plugin.applyAppBuildGradle(once);
    expect(twice).toBe(once);
    expect(once).toContain(
      "def enableMinifyInReleaseBuilds = (findProperty('android.enableMinifyInReleaseBuilds') ?: true).toBoolean()",
    );
    expect(once).toContain(
      "def enableShrinkResources = (findProperty('android.enableShrinkResourcesInReleaseBuilds') ?: true).toBoolean()",
    );
    expect(once).toContain("            shrinkResources enableMinifyInReleaseBuilds && enableShrinkResources");
    expect(once).toContain('proguardFiles getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro"');
    expect(once).not.toContain('getDefaultProguardFile("proguard-android.txt")');
    expect(count(once, plugin.ABI_BLOCK_START)).toBe(1);
    expect(count(once, plugin.ABI_BLOCK_END)).toBe(1);
    expect(plugin.TARGET_RELEASE_ABIS).toEqual(["arm64-v8a", "armeabi-v7a", "x86_64", "x86"]);
    expect(once).toContain("splits {");
    expect(once).toContain("abi {");
    expect(once).toContain("enable gdotEnableAbiSplits");
    expect(once).toContain("universalApk true");
    expect(once).toContain("arm64-v8a,armeabi-v7a,x86_64,x86");
    expect(once).toContain('def gdotIsBundleTask = gdotTaskNames.any { it.contains("bundle") }');
    expect(once).toContain('def gdotIsReleaseTask = gdotTaskNames.any { it.contains("release") }');
    // ABI block sits after the android {} block and before the packagingOptions loop.
    expect(once.indexOf(plugin.ABI_BLOCK_START)).toBeLessThan(once.indexOf('["pickFirsts", "excludes"'));
    // Debug build type is left untouched (no ABI filtering there).
    expect(once).toContain("        debug {\n            signingConfig signingConfigs.debug\n        }");
  });

  it("applyAppBuildGradle replaces a stale marked ABI block instead of duplicating it", () => {
    const stale = FIXTURE_APP_BUILD_GRADLE + "\n" + plugin.ABI_BLOCK_START + "\n// old content\n" + plugin.ABI_BLOCK_END + "\n";
    const out = plugin.applyAppBuildGradle(stale);
    expect(count(out, plugin.ABI_BLOCK_START)).toBe(1);
    expect(out).not.toContain("// old content");
  });

  it("applyProguardRules injects every verified keep-rule in one marker-bounded block, idempotently", () => {
    const once = plugin.applyProguardRules(FIXTURE_PROGUARD);
    const twice = plugin.applyProguardRules(once);
    expect(twice).toBe(once);
    expect(once.startsWith("# Add project specific ProGuard rules here.")).toBe(true);
    expect(count(once, plugin.PROGUARD_BLOCK_START)).toBe(1);
    expect(count(once, plugin.PROGUARD_BLOCK_END)).toBe(1);
    const block = once.slice(once.indexOf(plugin.PROGUARD_BLOCK_START), once.indexOf(plugin.PROGUARD_BLOCK_END));
    for (const rule of REQUIRED_PROGUARD_RULES) expect(block).toContain(rule);
    expect(once).not.toMatch(/^-dontwarn\s+\*\*/m);
  });

  it("applyProguardRules works on an empty file and replaces stale marked blocks", () => {
    const empty = plugin.applyProguardRules("");
    expect(empty.startsWith(plugin.PROGUARD_BLOCK_START)).toBe(true);
    const stale = "# header\n\n" + plugin.PROGUARD_BLOCK_START + "\n-keep class old.** { *; }\n" + plugin.PROGUARD_BLOCK_END + "\n";
    const out = plugin.applyProguardRules(stale);
    expect(out).not.toContain("old.**");
    expect(count(out, plugin.PROGUARD_BLOCK_START)).toBe(1);
  });

  it("applyXcodeReleaseFlags sets all 7 flags on every Release config only, idempotently", () => {
    const { project, section } = makeXcodeFixture();
    plugin.applyXcodeReleaseFlags(project);
    const afterOnce = JSON.stringify(section);
    plugin.applyXcodeReleaseFlags(project);
    expect(JSON.stringify(section)).toBe(afterOnce);
    const expected = {
      DEAD_CODE_STRIPPING: "YES",
      DEBUG_INFORMATION_FORMAT: '"dwarf-with-dsym"',
      DEPLOYMENT_POSTPROCESSING: "YES",
      STRIP_INSTALLED_PRODUCT: "YES",
      STRIP_STYLE: '"all"',
      SWIFT_COMPILATION_MODE: "wholemodule",
      SWIFT_OPTIMIZATION_LEVEL: '"-O"',
    };
    expect(plugin.IOS_RELEASE_FLAGS).toEqual(expected);
    for (const id of ["PROJ_RELEASE", "TARGET_RELEASE"]) {
      expect((section[id] as XcodeCfg).buildSettings).toMatchObject(expected);
    }
    expect((section.PROJ_RELEASE as XcodeCfg).buildSettings?.COPY_PHASE_STRIP).toBe("YES");
    expect((section.PROJ_DEBUG as XcodeCfg).buildSettings).toEqual({ SWIFT_OPTIMIZATION_LEVEL: '"-Onone"' });
    expect(section.PROJ_RELEASE_comment).toBe("Release");
  });

  it("app.json registers the plugin", () => {
    const appJson = JSON.parse(readRepoFile("app.json")) as { expo: { plugins: unknown[] } };
    expect(appJson.expo.plugins).toContain("./plugins/with-gdot-release-hardening");
  });
});

// Checks against generated native projects run only when "expo prebuild" output exists locally.
const hasAndroid = requireGeneratedPathOrSkipLocally(
  path.join(REPO_ROOT, "android/app/build.gradle"),
  "generated android/ project",
);
const hasIos = requireGeneratedPathOrSkipLocally(
  path.join(REPO_ROOT, "ios/GDOTChat.xcodeproj/project.pbxproj"),
  "generated ios/ project",
);

describe.skipIf(!hasAndroid)("generated android/ project matches the release-hardening plugin", () => {
  it("gradle.properties enables R8 minification, resource shrinking and 768m Metaspace", () => {
    const props = readRepoFile("android/gradle.properties");
    expect(props).toMatch(/^android\.enableMinifyInReleaseBuilds=true$/m);
    expect(props).toMatch(/^android\.enableShrinkResourcesInReleaseBuilds=true$/m);
    expect(props).toMatch(/^org\.gradle\.jvmargs=.*-XX:MaxMetaspaceSize=768m/m);
  });

  it("app/build.gradle and proguard-rules.pro are already in plugin-applied (fixed-point) form", () => {
    const gradle = readRepoFile("android/app/build.gradle");
    expect(plugin.applyAppBuildGradle(gradle)).toBe(gradle);
    expect(gradle).toContain("minifyEnabled enableMinifyInReleaseBuilds");
    const rules = readRepoFile("android/app/proguard-rules.pro");
    expect(plugin.applyProguardRules(rules)).toBe(rules);
    for (const rule of REQUIRED_PROGUARD_RULES) expect(rules).toContain(rule);
  });
});

describe.skipIf(!hasIos)("generated ios/ project matches the release-hardening plugin", () => {
  it("project-level and target-level Release configs contain all 7 flags", () => {
    const pbxproj = readRepoFile("ios/GDOTChat.xcodeproj/project.pbxproj");
    for (const id of ["83CBBA211A601CBA00E9B192", "13B07F951A680F5B00A75B9A"]) {
      const block = extractPbxConfigBlock(pbxproj, id);
      for (const flag of REQUIRED_IOS_FLAGS) expect(block).toContain(flag);
    }
  });
});
