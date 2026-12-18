/**
 * Expo config plugin for Round 5 Step 5a (Intranet & Local Reproducible Release):
 * - Disables Android/Google Auto Backup (android:allowBackup="false", android:fullBackupContent="false",
 *   removes android:dataExtractionRules).
 * - Strips leftover expo.modules.updates.* <meta-data> entries from AndroidManifest.xml.
 * - Adds Round 5 Android permissions (foreground service, notifications, APK install, boot, wake lock,
 *   battery optimization exemption).
 * - Writes android/app/src/main/res/xml/gdot_update_file_paths.xml and registers a scoped
 *   androidx.core.content.FileProvider restricted to cache/updates/.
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
  "android.permission.REQUEST_INSTALL_PACKAGES",
  "android.permission.RECEIVE_BOOT_COMPLETED",
  "android.permission.WAKE_LOCK",
  "android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS",
];

export const FILE_PROVIDER_AUTHORITY = "${applicationId}.gdot.updateprovider";
export const RELEASE_SIGNING_MARKER = "// GDOT_RELEASE_SIGNING_CONFIGURED";

export function patchAndroidManifest(manifest) {
  if (!manifest["uses-permission"]) {
    manifest["uses-permission"] = [];
  }
  const existingPerms = new Set(
    manifest["uses-permission"].map((p) => p && p.$ && p.$["android:name"]).filter(Boolean),
  );
  for (const perm of REQUIRED_PERMISSIONS) {
    if (!existingPerms.has(perm)) {
      manifest["uses-permission"].push({ $: { "android:name": perm } });
      existingPerms.add(perm);
    }
  }

  const app = manifest.application && manifest.application[0];
  if (app && app.$) {
    app.$["android:allowBackup"] = "false";
    app.$["android:fullBackupContent"] = "false";
    delete app.$["android:dataExtractionRules"];

    const currentReplace = app.$["tools:replace"]
      ? app.$["tools:replace"].split(",").map((s) => s.trim()).filter(Boolean)
      : [];
    for (const attr of ["android:allowBackup", "android:fullBackupContent"]) {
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

    if (!Array.isArray(app.provider)) {
      app.provider = [];
    }
    const hasUpdateProvider = app.provider.some(
      (p) => p && p.$ && p.$["android:authorities"] === FILE_PROVIDER_AUTHORITY,
    );
    if (!hasUpdateProvider) {
      app.provider.push({
        $: {
          "android:name": "androidx.core.content.FileProvider",
          "android:authorities": FILE_PROVIDER_AUTHORITY,
          "android:exported": "false",
          "android:grantUriPermissions": "true",
        },
        "meta-data": [
          {
            $: {
              "android:name": "android.support.FILE_PROVIDER_PATHS",
              "android:resource": "@xml/gdot_update_file_paths",
            },
          },
        ],
      });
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

export function patchAppBuildGradle(contents) {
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
      const xmlDir = path.join(cfg.modRequest.platformProjectRoot, "app/src/main/res/xml");
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(path.join(xmlDir, "gdot_update_file_paths.xml"), UPDATE_FILE_PATHS_XML, "utf8");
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
