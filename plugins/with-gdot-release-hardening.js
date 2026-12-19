/**
 * Expo config plugin for release-build hardening (survives "expo prebuild --clean"):
 * - Android: enables R8 minification + resource shrinking, bumps Gradle Metaspace for R8,
 *   uses proguard-android-optimize.txt, enables per-ABI split APKs (arm64-v8a, armeabi-v7a,
 *   x86_64, x86) + universal fallback for release APK builds (skipped for AAB bundle* tasks),
 *   and injects verified keep-rules for libsignal, SQLCipher, Expo Modules Core, React Native/Nitro
 *   and all GDOT native modules.
 * - iOS: sets explicit stripping / optimization flags on every Release XCBuildConfiguration.
 * Every transform is exported and idempotent (applying it twice yields identical output).
 */
import fs from "node:fs";
import path from "node:path";
import configPlugins from "@expo/config-plugins";

const { withAppBuildGradle, withDangerousMod, withGradleProperties, withXcodeProject } = configPlugins;

export const GRADLE_PROPERTIES = {
  "android.enableMinifyInReleaseBuilds": "true",
  "android.enableShrinkResourcesInReleaseBuilds": "true",
};
export const GRADLE_JVMARGS = "-Xmx3072m -XX:MaxMetaspaceSize=768m";

export const ABI_BLOCK_START = "// >>> GDOT_RELEASE_HARDENING_ABI_START";
export const ABI_BLOCK_END = "// <<< GDOT_RELEASE_HARDENING_ABI_END";
export const PROGUARD_BLOCK_START = "# >>> GDOT_RELEASE_HARDENING_PROGUARD_START";
export const PROGUARD_BLOCK_END = "# <<< GDOT_RELEASE_HARDENING_PROGUARD_END";

export const TARGET_RELEASE_ABIS = ["arm64-v8a", "armeabi-v7a", "x86_64", "x86"];

export const ABI_BLOCK = [
  ABI_BLOCK_START,
  "// PERF-08: Per-ABI split APKs + universal fallback for release APK builds.",
  "// Automatically disabled for Google Play AAB (bundle*) tasks (Play splits AABs itself and AGP rejects splits.abi on bundle tasks)",
  "// and for debug builds so debug/CI workflows continue emitting a single app-intranet-debug.apk.",
  "// Override target ABIs via -PgdotSplitAbis=arm64-v8a,armeabi-v7a,x86_64,x86.",
  "def gdotTaskNames = gradle.startParameter.taskNames.collect { it.toLowerCase() }",
  'def gdotIsBundleTask = gdotTaskNames.any { it.contains("bundle") }',
  'def gdotIsReleaseTask = gdotTaskNames.any { it.contains("release") }',
  'def gdotEnableAbiSplits = !gdotIsBundleTask && (gdotIsReleaseTask || (findProperty("gdotEnableAbiSplits") ?: "false").toString().toBoolean())',
  'def gdotSplitAbisRaw = (findProperty("gdotSplitAbis") ?: "' + TARGET_RELEASE_ABIS.join(",") + '").toString()',
  'def gdotSplitAbis = gdotSplitAbisRaw.split(",").collect { it.trim() }.findAll { !it.isEmpty() }',
  "",
  "android {",
  "    splits {",
  "        abi {",
  "            enable gdotEnableAbiSplits",
  "            reset()",
  "            include(*gdotSplitAbis)",
  "            universalApk true",
  "        }",
  "    }",
  "}",
  ABI_BLOCK_END,
].join("\n");

export const PROGUARD_RULES = [
  PROGUARD_BLOCK_START,
  "# Managed by plugins/with-gdot-release-hardening.js. Do not edit inside this block.",
  "",
  "# react-native-reanimated, TurboModules & fbjni",
  "-keep class com.swmansion.reanimated.** { *; }",
  "-keep class com.facebook.react.turbomodule.** { *; }",
  "-keep class com.facebook.jni.** { *; }",
  "-keep @com.facebook.proguard.annotations.DoNotStrip class *",
  "-keepclassmembers class * {",
  "  @com.facebook.proguard.annotations.DoNotStrip *;",
  "}",
  "",
  "# org.signal:libsignal-android / libsignal-client (Rust JNI bridge via libsignal_jni.so).",
  "# The AAR ships no consumer rules; native code resolves classes, callbacks and stores by name.",
  "-keep class org.signal.libsignal.** { *; }",
  "-keep interface org.signal.libsignal.** { *; }",
  "-keep enum org.signal.libsignal.** { *; }",
  "",
  "# expo-sqlite + bundled SQLCipher C++ JNI bindings (no consumer rules shipped)",
  "-keep class expo.modules.sqlite.** { *; }",
  "-keep class net.sqlcipher.** { *; }",
  "-keep class net.zetetic.** { *; }",
  "",
  "# Expo Modules Core reflection & JNI",
  "-keep @expo.modules.core.interfaces.DoNotStrip class *",
  "-keepclassmembers class * {",
  "  @expo.modules.core.interfaces.DoNotStrip *;",
  "}",
  "-keep class expo.modules.kotlin.** { *; }",
  "-keep class * extends expo.modules.kotlin.modules.Module {",
  "  public <init>();",
  "  public expo.modules.kotlin.modules.ModuleDefinitionData definition();",
  "}",
  "-keep class * extends expo.modules.kotlin.views.ExpoView {",
  "  public <init>(android.content.Context);",
  "  public <init>(android.content.Context, expo.modules.kotlin.AppContext);",
  "}",
  "",
  "# react-native-nitro-modules & react-native-quick-crypto (fbjni / C++ HybridObject)",
  "-keep class com.margelo.nitro.** { *; }",
  "",
  "# GDOT-chat custom native Expo modules, foreground services and views",
  "-keep class expo.modules.gdotlibsignal.** { *; }",
  "-keep class expo.modules.gdotmesh.** { *; }",
  "-keep class expo.modules.gdottlspinning.** { *; }",
  "-keep class expo.modules.gdotbackgroundsync.** { *; }",
  "-keep class expo.modules.gdotapkupdater.** { *; }",
  "-keep class expo.modules.gdotencryptedmedia.** { *; }",
  "-keep class expo.modules.gdothardwarekeys.** { *; }",
  "",
  "# Android app entrypoints referenced from AndroidManifest.xml",
  "-keep class com.gdotchat.app.MainActivity { *; }",
  "-keep class com.gdotchat.app.MainApplication { *; }",
  "",
  "# Preserve all JNI native method names/signatures",
  "-keepclasseswithmembernames,includedescriptorclasses class * {",
  "  native <methods>;",
  "}",
  "",
  "# Keep file/line info so crash stack traces can be deobfuscated with mapping.txt",
  "-keepattributes SourceFile,LineNumberTable",
  PROGUARD_BLOCK_END,
].join("\n");

export const IOS_RELEASE_FLAGS = {
  DEAD_CODE_STRIPPING: "YES",
  DEBUG_INFORMATION_FORMAT: '"dwarf-with-dsym"',
  DEPLOYMENT_POSTPROCESSING: "YES",
  STRIP_INSTALLED_PRODUCT: "YES",
  STRIP_STYLE: '"all"',
  SWIFT_COMPILATION_MODE: "wholemodule",
  SWIFT_OPTIMIZATION_LEVEL: '"-O"',
};

function escapeRegExp(s) {
  return s.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
}

function stripMarkedBlock(src, start, end) {
  const re = new RegExp("\\n*" + escapeRegExp(start) + "[\\s\\S]*?" + escapeRegExp(end) + "\\n*", "g");
  return src.replace(re, "\n");
}

/** Gradle properties: array of { type: "property" | "comment" | "empty", key?, value? }. */
export function applyGradleProperties(items) {
  const out = Array.isArray(items) ? items.map((i) => ({ ...i })) : [];
  for (const [key, value] of Object.entries(GRADLE_PROPERTIES)) {
    const existing = out.find((i) => i.type === "property" && i.key === key);
    if (existing) existing.value = value;
    else out.push({ type: "property", key, value });
  }
  const jvm = out.find((i) => i.type === "property" && i.key === "org.gradle.jvmargs");
  if (jvm) {
    const rest = String(jvm.value)
      .split(/\s+/)
      .filter((a) => a && !a.startsWith("-Xmx") && !a.startsWith("-XX:MaxMetaspaceSize="));
    jvm.value = [GRADLE_JVMARGS, ...rest].join(" ");
  } else {
    out.push({ type: "property", key: "org.gradle.jvmargs", value: GRADLE_JVMARGS });
  }
  return out;
}

/** android/app/build.gradle contents. */
export function applyAppBuildGradle(src) {
  let out = src;
  out = out.replace(
    /def enableMinifyInReleaseBuilds = \(findProperty\('android\.enableMinifyInReleaseBuilds'\) \?: (?:false|true)\)\.toBoolean\(\)/,
    "def enableMinifyInReleaseBuilds = (findProperty('android.enableMinifyInReleaseBuilds') ?: true).toBoolean()",
  );
  out = out.replace(
    /def enableShrinkResources = .*findProperty\('android\.enableShrinkResourcesInReleaseBuilds'\).*\n(\s*)shrinkResources .*/,
    (_m, indent) =>
      "def enableShrinkResources = (findProperty('android.enableShrinkResourcesInReleaseBuilds') ?: true).toBoolean()\n" +
      indent +
      "shrinkResources enableMinifyInReleaseBuilds && enableShrinkResources",
  );
  out = out.replace(
    'proguardFiles getDefaultProguardFile("proguard-android.txt"), "proguard-rules.pro"',
    'proguardFiles getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro"',
  );
  out = stripMarkedBlock(out, ABI_BLOCK_START, ABI_BLOCK_END);
  // Insert the release-only ABI block right after the top-level android { ... } block.
  const anchor = out.search(/^\/\/ Apply static values from .gradle\.properties./m);
  if (anchor !== -1) {
    out = out.slice(0, anchor).replace(/\n*$/, "\n\n") + ABI_BLOCK + "\n\n" + out.slice(anchor);
  } else {
    out = out.replace(/\n*$/, "\n\n") + ABI_BLOCK + "\n";
  }
  return out;
}

/** android/app/proguard-rules.pro contents. */
export function applyProguardRules(src) {
  const base = stripMarkedBlock(src || "", PROGUARD_BLOCK_START, PROGUARD_BLOCK_END).replace(/\n*$/, "");
  return (base ? base + "\n\n" : "") + PROGUARD_RULES + "\n";
}

/** Xcode project (xcode npm package object): sets flags on every Release XCBuildConfiguration. */
export function applyXcodeReleaseFlags(project) {
  const section = project.pbxXCBuildConfigurationSection();
  for (const [key, cfg] of Object.entries(section)) {
    if (key.endsWith("_comment") || !cfg || typeof cfg !== "object") continue;
    if (cfg.name !== "Release" && cfg.name !== '"Release"') continue;
    cfg.buildSettings = cfg.buildSettings || {};
    Object.assign(cfg.buildSettings, IOS_RELEASE_FLAGS);
  }
  return project;
}

function withGdotReleaseHardening(config) {
  config = withGradleProperties(config, (cfg) => {
    cfg.modResults = applyGradleProperties(cfg.modResults);
    return cfg;
  });
  config = withAppBuildGradle(config, (cfg) => {
    if (cfg.modResults.language === "groovy") {
      cfg.modResults.contents = applyAppBuildGradle(cfg.modResults.contents);
    }
    return cfg;
  });
  config = withDangerousMod(config, [
    "android",
    async (cfg) => {
      const file = path.join(cfg.modRequest.platformProjectRoot, "app/proguard-rules.pro");
      const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
      const next = applyProguardRules(current);
      if (next !== current) fs.writeFileSync(file, next, "utf8");
      return cfg;
    },
  ]);
  config = withXcodeProject(config, (cfg) => {
    applyXcodeReleaseFlags(cfg.modResults);
    return cfg;
  });
  return config;
}

export default withGdotReleaseHardening;
