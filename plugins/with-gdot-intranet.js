/**
 * Expo config plugin for Round 5 Step 5a (Intranet & Local Reproducible Release) + SEC-07 hardening:
 * - Disables Android/Google Auto Backup (android:allowBackup="false", android:fullBackupContent="false") and
 *   points android:dataExtractionRules at res/xml/data_extraction_rules.xml, which excludes every domain from
 *   both <cloud-backup> and Android 12+ <device-transfer> (D2D / Smart Switch / cable migration).
 * - Strips SYSTEM_ALERT_WINDOW from the main manifest (src/debug keeps it for the RN dev overlay).
 * - Adds Gradle productFlavors (dimension "distribution"): "intranet" (default, direct/sideloaded APK with the
 *   APK self-updater) and "play" (Google Play, no REQUEST_INSTALL_PACKAGES, no update FileProvider).
 *   REQUEST_INSTALL_PACKAGES + the scoped update FileProvider live only in src/intranet/AndroidManifest.xml.
 * - SEC-29: REQUEST_IGNORE_BATTERY_OPTIMIZATIONS (Google Play restricted permission) is also intranet-only and
 *   stripped from the main manifest; legacy READ/WRITE_EXTERNAL_STORAGE are bounded with android:maxSdkVersion.
 * - Strips leftover expo.modules.updates.* <meta-data> entries from AndroidManifest.xml.
 * - Adds Round 5 Android permissions (foreground service, notifications, boot, wake lock,
 *   battery optimization exemption).
 * - Writes android/app/src/intranet/res/xml/gdot_update_file_paths.xml (FileProvider scoped to cache/updates/).
 * - Wires android/app/build.gradle release signing via external environment variables or Gradle
 *   properties (GDOT_RELEASE_STORE_FILE, GDOT_RELEASE_STORE_PASSWORD, GDOT_RELEASE_KEY_ALIAS,
 *   GDOT_RELEASE_KEY_PASSWORD) or ~/.gdot-release-signing.properties, failing closed on release
 *   tasks when release signing is missing (while keeping debug builds working normally).
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  withAndroidManifest,
  withAppBuildGradle,
  withDangerousMod,
} = require("@expo/config-plugins");

export const UPDATE_FILE_PATHS_XML = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<paths xmlns:android="http://schemas.android.com/apk/res/android">',
  '  <cache-path name="apk_updates" path="updates/" />',
  '</paths>',
  '',
].join("\n");

export const REQUIRED_PERMISSIONS = [
  "android.permission.FOREGROUND_SERVICE",
  "android.permission.FOREGROUND_SERVICE_DATA_SYNC",
  "android.permission.POST_NOTIFICATIONS",
  "android.permission.RECEIVE_BOOT_COMPLETED",
  "android.permission.WAKE_LOCK",
];

/**
 * SEC-29: legacy external-storage permissions are only meaningful on older Android versions
 * (READ_EXTERNAL_STORAGE is not granted on API 33+, WRITE_EXTERNAL_STORAGE on API 29/30+ with scoped storage).
 * Bound them with android:maxSdkVersion so modern devices never see them in the merged manifest.
 */
export const STORAGE_PERMISSION_MAX_SDK = {
  "android.permission.READ_EXTERNAL_STORAGE": "32",
  "android.permission.WRITE_EXTERNAL_STORAGE": "28",
};

export const FILE_PROVIDER_AUTHORITY = "${applicationId}.gdot.updateprovider";

/**
 * Permissions that must never appear in src/main/AndroidManifest.xml (SEC-07 / SEC-29).
 * REQUEST_IGNORE_BATTERY_OPTIMIZATIONS is a Google Play restricted permission; it lives in
 * src/intranet/AndroidManifest.xml only, so the play flavor never declares it.
 */
export const MAIN_MANIFEST_FORBIDDEN_PERMISSIONS = [
  "android.permission.SYSTEM_ALERT_WINDOW",
  "android.permission.REQUEST_INSTALL_PACKAGES",
  "android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS",
];

export const DATA_EXTRACTION_RULES_RESOURCE = "@xml/data_extraction_rules";
const EXCLUDED_DOMAINS = ["root", "file", "database", "sharedpref", "external"];

export const DATA_EXTRACTION_RULES_XML = [
  '<?xml version="1.0" encoding="utf-8"?>',
  "<data-extraction-rules>",
  '  <cloud-backup disableIfNoEncryptionCapabilities="true">',
  ...EXCLUDED_DOMAINS.map((d) => '    <exclude domain="' + d + '" path="." />'),
  "  </cloud-backup>",
  "  <device-transfer>",
  ...EXCLUDED_DOMAINS.map((d) => '    <exclude domain="' + d + '" path="." />'),
  "  </device-transfer>",
  "</data-extraction-rules>",
  "",
].join("\n");

export const INTRANET_MANIFEST_XML = [
  '<manifest xmlns:android="http://schemas.android.com/apk/res/android">',
  "  <!-- intranet flavor only: direct/sideloaded APK self-updates (SEC-07) and battery-optimization exemption (SEC-29). The play flavor never declares these. -->",
  '  <uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES"/>',
  '  <uses-permission android:name="android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS"/>',
  "  <application>",
  '    <provider android:name="androidx.core.content.FileProvider" android:authorities="' + FILE_PROVIDER_AUTHORITY + '" android:exported="false" android:grantUriPermissions="true">',
  '      <meta-data android:name="android.support.FILE_PROVIDER_PATHS" android:resource="@xml/gdot_update_file_paths"/>',
  "    </provider>",
  "  </application>",
  "</manifest>",
  "",
].join("\n");

export const DISTRIBUTION_FLAVORS_MARKER = "// GDOT_DISTRIBUTION_FLAVORS";

const DISTRIBUTION_FLAVORS_BLOCK = [
  "    " + DISTRIBUTION_FLAVORS_MARKER + " (SEC-07): intranet = direct APK + self-updater (default), play = Google Play.",
  '    flavorDimensions "distribution"',
  "    productFlavors {",
  "        intranet {",
  '            dimension "distribution"',
  "            isDefault = true",
  "            buildConfigField \"String\", \"GDOT_DISTRIBUTION_CHANNEL\", '\"intranet\"'",
  '            buildConfigField "boolean", "GDOT_APK_SELF_UPDATE_ENABLED", "true"',
  "        }",
  "        play {",
  '            dimension "distribution"',
  "            buildConfigField \"String\", \"GDOT_DISTRIBUTION_CHANNEL\", '\"play\"'",
  '            buildConfigField "boolean", "GDOT_APK_SELF_UPDATE_ENABLED", "false"',
  "        }",
  "    }",
].join("\n");
export const RELEASE_SIGNING_MARKER = "// GDOT_RELEASE_SIGNING_CONFIGURED";

export function patchAndroidManifest(manifest) {
  if (!manifest["uses-permission"]) {
    manifest["uses-permission"] = [];
  }
  const existingPerms = new Set(
    manifest["uses-permission"].map((p) => p && p.$ && p.$["android:name"]).filter(Boolean),
  );
  manifest["uses-permission"] = manifest["uses-permission"].filter((p) => {
    const name = p && p.$ && p.$["android:name"];
    return !MAIN_MANIFEST_FORBIDDEN_PERMISSIONS.includes(name);
  });
  for (const perm of MAIN_MANIFEST_FORBIDDEN_PERMISSIONS) existingPerms.delete(perm);
  for (const perm of REQUIRED_PERMISSIONS) {
    if (!existingPerms.has(perm)) {
      manifest["uses-permission"].push({ $: { "android:name": perm } });
      existingPerms.add(perm);
    }
  }

  // SEC-29: cap legacy storage permissions (only when present; never add them).
  for (const entry of manifest["uses-permission"]) {
    const name = entry && entry.$ && entry.$["android:name"];
    if (!name || !Object.prototype.hasOwnProperty.call(STORAGE_PERMISSION_MAX_SDK, name)) continue;
    const bound = STORAGE_PERMISSION_MAX_SDK[name];
    const current = entry.$["android:maxSdkVersion"];
    const currentNum = current === undefined || current === null || String(current).trim() === "" ? NaN : Number(current);
    if (!Number.isFinite(currentNum) || currentNum > Number(bound)) {
      entry.$["android:maxSdkVersion"] = bound;
    }
    // expo-file-system / expo-image-picker ship these permissions WITHOUT maxSdkVersion, and Expo's
    // expo-max-sdk-override-plugin strips android:maxSdkVersion from the final merged manifest whenever
    // any source declares the permission without it. tools:node="replace" makes the app's bounded
    // declaration replace the library ones, so the bound survives into the packaged manifest.
    entry.$["tools:node"] = "replace";
  }

  const app = manifest.application && manifest.application[0];
  if (app && app.$) {
    app.$["android:allowBackup"] = "false";
    app.$["android:fullBackupContent"] = "false";
    app.$["android:dataExtractionRules"] = DATA_EXTRACTION_RULES_RESOURCE;

    const currentReplace = app.$["tools:replace"]
      ? app.$["tools:replace"].split(",").map((s) => s.trim()).filter(Boolean)
      : [];
    for (const attr of ["android:allowBackup", "android:fullBackupContent", "android:dataExtractionRules"]) {
      if (!currentReplace.includes(attr)) {
        currentReplace.push(attr);
      }
    }
    app.$["tools:replace"] = currentReplace.join(",");
  }

  if (app) {
    if (Array.isArray(app["meta-data"])) {
      app["meta-data"] = app["meta-data"].filter((m) => {
        const name = m && m.$ && m.$["android:name"];
        return !(typeof name === "string" && name.startsWith("expo.modules.updates."));
      });
    }

    // The APK update FileProvider belongs to src/intranet/AndroidManifest.xml only (SEC-07).
    if (Array.isArray(app.provider)) {
      app.provider = app.provider.filter(
        (p) => !(p && p.$ && p.$["android:authorities"] === FILE_PROVIDER_AUTHORITY),
      );
      if (app.provider.length === 0) delete app.provider;
    }
  }

  return manifest;
}

const RELEASE_SIGNING_HELPER_BLOCK = [
  RELEASE_SIGNING_MARKER,
  "def gdotSigningProps = new Properties()",
  "def gdotSigningPropsPath = System.getenv('GDOT_RELEASE_SIGNING_PROPERTIES') ?: (System.getProperty('user.home') + '/.gdot-release-signing.properties')",
  "def gdotSigningPropsFile = file(gdotSigningPropsPath)",
  "if (gdotSigningPropsFile.exists()) {",
  "    gdotSigningPropsFile.withInputStream { gdotSigningProps.load(it) }",
  "}",
  "def gdotReleaseProp = { String key ->",
  "    def envVal = System.getenv(key)",
  "    if (envVal != null && !envVal.trim().isEmpty()) return envVal.trim()",
  "    def gradleVal = findProperty(key)",
  "    if (gradleVal != null && !gradleVal.toString().trim().isEmpty()) return gradleVal.toString().trim()",
  "    def fileVal = gdotSigningProps.getProperty(key)",
  "    if (fileVal != null && !fileVal.trim().isEmpty()) return fileVal.trim()",
  "    return null",
  "}",
  "def gdotReleaseStoreFile = gdotReleaseProp('GDOT_RELEASE_STORE_FILE')",
  "def gdotReleaseStorePassword = gdotReleaseProp('GDOT_RELEASE_STORE_PASSWORD')",
  "def gdotReleaseKeyAlias = gdotReleaseProp('GDOT_RELEASE_KEY_ALIAS')",
  "def gdotReleaseKeyPassword = gdotReleaseProp('GDOT_RELEASE_KEY_PASSWORD')",
  "def gdotHasReleaseSigning = gdotReleaseStoreFile && gdotReleaseStorePassword && gdotReleaseKeyAlias && gdotReleaseKeyPassword",
].join("\n");

const RELEASE_SIGNING_CONFIG_BLOCK = [
  '        release {',
  '            if (gdotHasReleaseSigning) {',
  '                storeFile file(gdotReleaseStoreFile)',
  '                storePassword gdotReleaseStorePassword',
  '                keyAlias gdotReleaseKeyAlias',
  '                keyPassword gdotReleaseKeyPassword',
  '            }',
  '        }',
].join("\n");

const RELEASE_SIGNING_GUARD_BLOCK = [
  '',
  'gradle.taskGraph.whenReady { taskGraph ->',
  '    def needsReleaseSigning = taskGraph.allTasks.any { task ->',
  '        task.project == project && (task.name ==~ /.*(?:assemble|bundle|package).*Release.*/)',
  '    }',
  '    if (needsReleaseSigning) {',
  '        if (!gdotHasReleaseSigning) {',
  '            throw new GradleException(',
  '                "GDOT release signing is required for release builds. " +',
  '                "Set GDOT_RELEASE_STORE_FILE, GDOT_RELEASE_STORE_PASSWORD, GDOT_RELEASE_KEY_ALIAS, and GDOT_RELEASE_KEY_PASSWORD " +',
  '                "(or ~/.gdot-release-signing.properties). Generate a keystore outside the repo with tools/build/generate-release-keystore.sh."',
  '            )',
  '        }',
  '        if (!file(gdotReleaseStoreFile).exists()) {',
  '            throw new GradleException("GDOT release keystore file does not exist: " + gdotReleaseStoreFile)',
  '        }',
  '    }',
  '}',
  '',
].join("\n");

export function patchDistributionFlavors(contents) {
  if (contents.includes(DISTRIBUTION_FLAVORS_MARKER)) {
    return contents;
  }
  const pattern = /\n(\s*)signingConfigs\s*\{/;
  if (!pattern.test(contents)) {
    throw new Error("with-gdot-intranet: could not locate signingConfigs { in android/app/build.gradle");
  }
  return contents.replace(pattern, (match) => "\n" + DISTRIBUTION_FLAVORS_BLOCK + match);
}

export function patchAppBuildGradle(contents) {
  return patchDistributionFlavors(patchReleaseSigning(contents));
}

function patchReleaseSigning(contents) {
  if (contents.includes(RELEASE_SIGNING_MARKER)) {
    return contents;
  }

  let src = contents;

  if (!/\nandroid\s*\{/.test(src)) {
    throw new Error("with-gdot-intranet: could not locate android { block in android/app/build.gradle");
  }
  src = src.replace(/\nandroid\s*\{/, "\n" + RELEASE_SIGNING_HELPER_BLOCK + "\n\nandroid {");

  const signingConfigsPattern = /(signingConfigs\s*\{\s*debug\s*\{[\s\S]*?\n\s*\})/;
  if (!signingConfigsPattern.test(src)) {
    throw new Error("with-gdot-intranet: could not locate signingConfigs { debug { ... } } in android/app/build.gradle");
  }
  src = src.replace(signingConfigsPattern, "$1\n" + RELEASE_SIGNING_CONFIG_BLOCK);

  const releaseBlockPattern = /(buildTypes\s*\{[\s\S]*?release\s*\{[\s\S]*?)signingConfig\s+signingConfigs\.debug/;
  if (!releaseBlockPattern.test(src)) {
    throw new Error("with-gdot-intranet: could not locate signingConfig signingConfigs.debug in buildTypes.release");
  }
  src = src.replace(releaseBlockPattern, "$1signingConfig signingConfigs.release");

  src = src.trimEnd() + "\n" + RELEASE_SIGNING_GUARD_BLOCK;
  return src;
}

export default function withGdotIntranet(config) {
  config = withDangerousMod(config, [
    "android",
    async (cfg) => {
      const appSrc = path.join(cfg.modRequest.platformProjectRoot, "app/src");
      const mainXmlDir = path.join(appSrc, "main/res/xml");
      fs.mkdirSync(mainXmlDir, { recursive: true });
      fs.writeFileSync(path.join(mainXmlDir, "data_extraction_rules.xml"), DATA_EXTRACTION_RULES_XML, "utf8");
      // The update FileProvider paths are intranet-only; never bundle them into play builds.
      fs.rmSync(path.join(mainXmlDir, "gdot_update_file_paths.xml"), { force: true });

      const intranetXmlDir = path.join(appSrc, "intranet/res/xml");
      fs.mkdirSync(intranetXmlDir, { recursive: true });
      fs.writeFileSync(path.join(intranetXmlDir, "gdot_update_file_paths.xml"), UPDATE_FILE_PATHS_XML, "utf8");
      fs.writeFileSync(path.join(appSrc, "intranet/AndroidManifest.xml"), INTRANET_MANIFEST_XML, "utf8");
      return cfg;
    },
  ]);

  config = withAndroidManifest(config, (cfg) => {
    patchAndroidManifest(cfg.modResults.manifest);
    return cfg;
  });

  config = withAppBuildGradle(config, (cfg) => {
    cfg.modResults.contents = patchAppBuildGradle(cfg.modResults.contents);
    return cfg;
  });

  return config;
}
