import { describe, expect, it } from "vitest";
import withGdotIntranet, {
  FILE_PROVIDER_AUTHORITY,
  patchAndroidManifest,
  patchAppBuildGradle,
  RELEASE_SIGNING_MARKER,
  REQUIRED_PERMISSIONS,
  UPDATE_FILE_PATHS_XML,
} from "../../plugins/with-gdot-intranet.js";

const SAMPLE_GRADLE = `
android {
    namespace 'com.example.test'
    defaultConfig {
        applicationId 'com.example.test'
        versionCode 1
        versionName "0.3.0"
    }
    signingConfigs {
        debug {
            storeFile file('debug.keystore')
            storePassword 'android'
            keyAlias 'androiddebugkey'
            keyPassword 'android'
        }
    }
    buildTypes {
        debug {
            signingConfig signingConfigs.debug
        }
        release {
            signingConfig signingConfigs.debug
            minifyEnabled false
        }
    }
}
`;

describe("plugins/with-gdot-intranet", () => {
  it("exports a default Expo config plugin function", () => {
    expect(typeof withGdotIntranet).toBe("function");
  });

  it("scopes gdot_update_file_paths.xml strictly to cache/updates/", () => {
    expect(UPDATE_FILE_PATHS_XML).toContain('<cache-path name="apk_updates" path="updates/" />');
    expect(UPDATE_FILE_PATHS_XML).not.toContain("external-path");
    expect(UPDATE_FILE_PATHS_XML).not.toContain("root-path");
  });

  it("disables Android Auto Backup, strips expo.modules.updates metadata, adds permissions and scoped FileProvider idempotently", () => {
    const manifest: {
      "uses-permission": { $: { "android:name": string } }[];
      application: {
        $: Record<string, string>;
        "meta-data": { $: { "android:name": string; "android:value": string } }[];
        provider?: {
          $: Record<string, string>;
          "meta-data": { $: Record<string, string> }[];
        }[];
      }[];
    } = {
      "uses-permission": [{ $: { "android:name": "android.permission.INTERNET" } }],
      application: [
        {
          $: {
            "android:name": ".MainApplication",
            "android:allowBackup": "true",
            "android:fullBackupContent": "@xml/secure_store_backup_rules",
            "android:dataExtractionRules": "@xml/secure_store_data_extraction_rules",
          },
          "meta-data": [
            { $: { "android:name": "expo.modules.updates.ENABLED", "android:value": "false" } },
            { $: { "android:name": "expo.modules.updates.EXPO_UPDATES_CHECK_ON_LAUNCH", "android:value": "ALWAYS" } },
            { $: { "android:name": "com.example.KEEP_ME", "android:value": "1" } },
          ],
        },
      ],
    };

    patchAndroidManifest(manifest);
    // Run twice to verify idempotency.
    patchAndroidManifest(manifest);

    const app = manifest.application[0];
    expect(app.$["android:allowBackup"]).toBe("false");
    expect(app.$["android:fullBackupContent"]).toBe("false");
    expect(app.$["android:dataExtractionRules"]).toBeUndefined();
    expect(app.$["tools:replace"]).toContain("android:allowBackup");

    const metaNames = app["meta-data"].map((m) => m.$["android:name"]);
    expect(metaNames).toEqual(["com.example.KEEP_ME"]);

    const permNames = manifest["uses-permission"].map((p) => p.$["android:name"]);
    for (const required of REQUIRED_PERMISSIONS) {
      expect(permNames.filter((n) => n === required)).toHaveLength(1);
    }

    const providers = app.provider ?? [];
    const updateProviders = providers.filter((p) => p.$["android:authorities"] === FILE_PROVIDER_AUTHORITY);
    expect(updateProviders).toHaveLength(1);
    expect(updateProviders[0].$["android:name"]).toBe("androidx.core.content.FileProvider");
    expect(updateProviders[0].$["android:exported"]).toBe("false");
    expect(updateProviders[0].$["android:grantUriPermissions"]).toBe("true");
    expect(updateProviders[0]["meta-data"][0].$["android:resource"]).toBe("@xml/gdot_update_file_paths");
  });

  it("patches android/app/build.gradle to fail-closed release signing while preserving debug signing", () => {
    const patched = patchAppBuildGradle(SAMPLE_GRADLE);
    // Idempotent on second run.
    expect(patchAppBuildGradle(patched)).toBe(patched);

    expect(patched).toContain(RELEASE_SIGNING_MARKER);
    expect(patched).toContain("GDOT_RELEASE_STORE_FILE");
    expect(patched).toContain("GDOT_RELEASE_STORE_PASSWORD");
    expect(patched).toContain("GDOT_RELEASE_KEY_ALIAS");
    expect(patched).toContain("GDOT_RELEASE_KEY_PASSWORD");
    expect(patched).toContain("signingConfig signingConfigs.release");
    expect(patched).toContain("throw new GradleException(");

    // Debug buildType still uses signingConfigs.debug.
    const debugMatch = patched.match(/debug\s*\{[\s\S]*?signingConfig\s+signingConfigs\.debug/);
    expect(debugMatch).not.toBeNull();

    // Release buildType must NOT reference signingConfigs.debug.
    const releaseSection = patched.slice(patched.indexOf("release {"));
    const releaseEnd = releaseSection.indexOf("}");
    expect(releaseSection.slice(0, releaseEnd)).not.toContain("signingConfigs.debug");
  });
});
