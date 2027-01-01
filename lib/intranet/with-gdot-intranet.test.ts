import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { requireGeneratedPathOrSkipLocally } from "@/lib/test/ci-env-guard";
import withGdotIntranet, {
  DATA_EXTRACTION_RULES_RESOURCE,
  DATA_EXTRACTION_RULES_XML,
  DISTRIBUTION_FLAVORS_MARKER,
  FILE_PROVIDER_AUTHORITY,
  INTRANET_MANIFEST_XML,
  MAIN_MANIFEST_FORBIDDEN_PERMISSIONS,
  patchAndroidManifest,
  patchDistributionFlavors,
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

  it("hardens the main manifest: backup + D2D rules, no overlay / install permissions, no update FileProvider (idempotent)", () => {
    type Provider = { $: Record<string, string>; "meta-data": { $: Record<string, string> }[] };
    const manifest: {
      "uses-permission": { $: { "android:name": string } }[];
      application: {
        $: Record<string, string>;
        "meta-data": { $: { "android:name": string; "android:value": string } }[];
        provider?: Provider[];
      }[];
    } = {
      "uses-permission": [
        { $: { "android:name": "android.permission.INTERNET" } },
        { $: { "android:name": "android.permission.SYSTEM_ALERT_WINDOW" } },
        { $: { "android:name": "android.permission.REQUEST_INSTALL_PACKAGES" } },
      ],
      application: [
        {
          $: {
            "android:name": ".MainApplication",
            "android:allowBackup": "true",
            "android:fullBackupContent": "@xml/secure_store_backup_rules",
            "android:dataExtractionRules": "@xml/secure_store_data_extraction_rules",
            "tools:replace": "android:usesCleartextTraffic",
          },
          "meta-data": [
            { $: { "android:name": "expo.modules.updates.ENABLED", "android:value": "false" } },
            { $: { "android:name": "expo.modules.updates.EXPO_UPDATES_CHECK_ON_LAUNCH", "android:value": "ALWAYS" } },
            { $: { "android:name": "com.example.KEEP_ME", "android:value": "1" } },
          ],
          provider: [
            {
              $: { "android:name": "androidx.core.content.FileProvider", "android:authorities": FILE_PROVIDER_AUTHORITY },
              "meta-data": [],
            },
            { $: { "android:name": "com.example.OtherProvider", "android:authorities": "x.other" }, "meta-data": [] },
          ],
        },
      ],
    };

    patchAndroidManifest(manifest);
    const once = JSON.stringify(manifest);
    patchAndroidManifest(manifest);
    expect(JSON.stringify(manifest)).toBe(once);

    const app = manifest.application[0];
    expect(app.$["android:allowBackup"]).toBe("false");
    expect(app.$["android:fullBackupContent"]).toBe("false");
    expect(app.$["android:dataExtractionRules"]).toBe("@xml/data_extraction_rules");
    expect(DATA_EXTRACTION_RULES_RESOURCE).toBe("@xml/data_extraction_rules");
    expect(app.$["tools:replace"].split(",").sort()).toEqual(
      ["android:allowBackup", "android:dataExtractionRules", "android:fullBackupContent", "android:usesCleartextTraffic"].sort(),
    );

    expect(app["meta-data"].map((m) => m.$["android:name"])).toEqual(["com.example.KEEP_ME"]);

    const permNames = manifest["uses-permission"].map((p) => p.$["android:name"]);
    for (const required of REQUIRED_PERMISSIONS) {
      expect(permNames.filter((n) => n === required)).toHaveLength(1);
    }
    expect(REQUIRED_PERMISSIONS).not.toContain("android.permission.REQUEST_INSTALL_PACKAGES");
    expect(MAIN_MANIFEST_FORBIDDEN_PERMISSIONS).toEqual(
      expect.arrayContaining(["android.permission.SYSTEM_ALERT_WINDOW", "android.permission.REQUEST_INSTALL_PACKAGES"]),
    );
    for (const forbidden of MAIN_MANIFEST_FORBIDDEN_PERMISSIONS) {
      expect(permNames).not.toContain(forbidden);
    }

    const authorities = (app.provider ?? []).map((p) => p.$["android:authorities"]);
    expect(authorities).toEqual(["x.other"]);
  });

  it("intranet flavor manifest declares REQUEST_INSTALL_PACKAGES and the scoped update FileProvider", () => {
    expect(INTRANET_MANIFEST_XML).toContain('<uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES"/>');
    expect(INTRANET_MANIFEST_XML).toContain('android:name="androidx.core.content.FileProvider"');
    expect(INTRANET_MANIFEST_XML).toContain('android:authorities="' + FILE_PROVIDER_AUTHORITY + '"');
    expect(INTRANET_MANIFEST_XML).toContain('android:exported="false"');
    expect(INTRANET_MANIFEST_XML).toContain('android:grantUriPermissions="true"');
    expect(INTRANET_MANIFEST_XML).toContain('android:resource="@xml/gdot_update_file_paths"');
    expect(INTRANET_MANIFEST_XML).not.toContain("SYSTEM_ALERT_WINDOW");
  });

  it("data extraction rules exclude every domain from both cloud-backup and device-transfer", () => {
    const section = (tag: string) => {
      const m = DATA_EXTRACTION_RULES_XML.match(new RegExp("<" + tag + "[^>]*>([\\s\\S]*?)</" + tag + ">"));
      expect(m).not.toBeNull();
      return m![1];
    };
    expect(DATA_EXTRACTION_RULES_XML).toContain('<cloud-backup disableIfNoEncryptionCapabilities="true">');
    for (const tag of ["cloud-backup", "device-transfer"]) {
      const body = section(tag);
      for (const domain of ["root", "file", "database", "sharedpref", "external"]) {
        expect(body).toContain('<exclude domain="' + domain + '" path="." />');
      }
      expect(body).not.toContain("<include");
    }
  });

  it("adds intranet (default) and play product flavors idempotently", () => {
    const patched = patchAppBuildGradle(SAMPLE_GRADLE);
    expect(patchDistributionFlavors(patched)).toBe(patched);
    expect(patchAppBuildGradle(patched)).toBe(patched);
    expect(patched.split(DISTRIBUTION_FLAVORS_MARKER)).toHaveLength(2);
    expect(patched).toContain('flavorDimensions "distribution"');
    expect(patched).toMatch(/productFlavors\s*\{\s*intranet\s*\{[\s\S]*?isDefault = true[\s\S]*?GDOT_APK_SELF_UPDATE_ENABLED", "true"[\s\S]*?\}\s*play\s*\{[\s\S]*?'"play"'[\s\S]*?GDOT_APK_SELF_UPDATE_ENABLED", "false"/);
    expect(patched).toContain("buildConfigField \"String\", \"GDOT_DISTRIBUTION_CHANNEL\", '\"intranet\"'");
    // Flavors live inside android { } before signingConfigs.
    expect(patched.indexOf("productFlavors")).toBeGreaterThan(patched.indexOf("android {"));
    expect(patched.indexOf("productFlavors")).toBeLessThan(patched.indexOf("signingConfigs {"));
    // Release signing guard regex still matches flavored release tasks.
    const guard = /.*(?:assemble|bundle|package).*Release.*/;
    for (const task of ["assembleIntranetRelease", "bundlePlayRelease", "packagePlayRelease", "assembleRelease"]) {
      expect(guard.test(task)).toBe(true);
    }
    expect(guard.test("processPlayReleaseMainManifest")).toBe(false);
    // Already-signed gradle (older prebuild) still gains flavors.
    const signedOnly = patched.replace(/\n\s*\/\/ GDOT_DISTRIBUTION_FLAVORS[\s\S]*?\n    \}\n/, "\n");
    expect(signedOnly).not.toContain(DISTRIBUTION_FLAVORS_MARKER);
    expect(patchAppBuildGradle(signedOnly)).toContain(DISTRIBUTION_FLAVORS_MARKER);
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

  // android/ is generated by expo prebuild (gitignored); when present locally, verify it matches the plugin.
  const ANDROID_APP = path.resolve(__dirname, "../../android/app");
  it.skipIf(!requireGeneratedPathOrSkipLocally(ANDROID_APP, "generated android/ project"))("generated android/ project matches every SEC-07 invariant", () => {
    const read = (rel: string) => fs.readFileSync(path.join(ANDROID_APP, rel), "utf8");
    const main = read("src/main/AndroidManifest.xml");
    expect(main).toContain('android:dataExtractionRules="@xml/data_extraction_rules"');
    expect(main).toContain('android:allowBackup="false"');
    expect(main).toContain('android:fullBackupContent="false"');
    expect(main).toMatch(/tools:replace="[^"]*android:dataExtractionRules/);
    expect(main).not.toContain("SYSTEM_ALERT_WINDOW");
    expect(main).not.toContain("REQUEST_INSTALL_PACKAGES");
    expect(main).not.toContain("gdot.updateprovider");
    expect(read("src/debug/AndroidManifest.xml")).toContain("android.permission.SYSTEM_ALERT_WINDOW");
    expect(read("src/intranet/AndroidManifest.xml")).toBe(INTRANET_MANIFEST_XML);
    expect(read("src/intranet/res/xml/gdot_update_file_paths.xml")).toBe(UPDATE_FILE_PATHS_XML);
    expect(read("src/main/res/xml/data_extraction_rules.xml")).toBe(DATA_EXTRACTION_RULES_XML);
    expect(fs.existsSync(path.join(ANDROID_APP, "src/main/res/xml/gdot_update_file_paths.xml"))).toBe(false);
    const gradle = read("build.gradle");
    expect(gradle).toContain(DISTRIBUTION_FLAVORS_MARKER);
    expect(gradle).toContain('flavorDimensions "distribution"');
    expect(gradle).toContain(RELEASE_SIGNING_MARKER);
  });

  it("app.json avoids deprecated edgeToEdgeEnabled and disables expo-secure-store backup rules explicitly (SEC-07)", () => {
    const appJsonPath = path.resolve(process.cwd(), "app.json");
    const appJson = JSON.parse(fs.readFileSync(appJsonPath, "utf8")) as {
      expo: { android?: Record<string, unknown>; plugins?: unknown[] };
    };

    expect(appJson.expo.android ?? {}).not.toHaveProperty("edgeToEdgeEnabled");

    const secureStoreEntries = (appJson.expo.plugins ?? []).filter(
      (entry) => entry === "expo-secure-store" || (Array.isArray(entry) && entry[0] === "expo-secure-store"),
    );
    expect(secureStoreEntries).toHaveLength(1);
    expect(secureStoreEntries[0]).toEqual([
      "expo-secure-store",
      { configureAndroidBackup: false },
    ]);
  });

  it("expo-secure-store with configureAndroidBackup: false emits no warning and preserves SEC-07 with patchAndroidManifest", async () => {
    const { createRequire } = await import("node:module");
    const req = createRequire(import.meta.url);
    const secureStorePlugin = req("expo-secure-store/plugin/build/withSecureStore.js").default;
    const { evalModsAsync } = req("expo/config-plugins");
    const os = await import("node:os");
    const runManifestMod = async (configureAndroidBackup: boolean) => {
      const warnings: string[] = [];
      const origWarn = console.warn;
      console.warn = (...args: unknown[]) => {
        warnings.push(args.map(String).join(" "));
      };
      const manifest = {
        "uses-permission": [],
        application: [{ $: { "android:name": ".MainApplication", "android:allowBackup": "true" }, "meta-data": [] }],
      };
      patchAndroidManifest(manifest);
      try {
        const baseConfig = secureStorePlugin(
          { name: "Test", slug: "test" },
          { configureAndroidBackup },
        );
        // Wrap the real manifest mod with an in-memory base mod so evalModsAsync invokes it without touching disk.
        const modFn = baseConfig.mods.android.manifest;
        const result = await modFn({
          ...baseConfig,
          modRequest: {
            projectRoot: os.tmpdir(),
            platformProjectRoot: path.join(os.tmpdir(), "android"),
            platform: "android",
            modName: "manifest",
            introspect: false,
          },
          modResults: { manifest },
        });
        expect(evalModsAsync).toBeTypeOf("function");
        return { warnings, app: result.modResults.manifest.application[0].$ };
      } finally {
        console.warn = origWarn;
      }
    };

    const disabled = await runManifestMod(false);
    expect(disabled.warnings).toEqual([]);
    expect(disabled.app["android:allowBackup"]).toBe("false");
    expect(disabled.app["android:fullBackupContent"]).toBe("false");
    expect(disabled.app["android:dataExtractionRules"]).toBe(DATA_EXTRACTION_RULES_RESOURCE);

    // Sanity check: default (true) is what used to trigger the warning.
    const enabled = await runManifestMod(true);
    expect(enabled.warnings.some((w) => w.includes("Expo-secure-store tried to apply Android Auto Backup rules"))).toBe(true);
  });
});
