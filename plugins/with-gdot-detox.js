/**
 * Expo config plugin for Detox Android E2E testing (survives "expo prebuild --clean"):
 * - Adds local Detox Maven repo ($rootDir/../node_modules/detox/Detox-android) to android/build.gradle.
 * - Wires testBuildType, testInstrumentationRunner, androidTestImplementation('com.wix:detox:+'),
 *   junit, and Espresso 3.7.0 / androidx.test 1.7.0 forces for androidTest configurations
 *   (required on Android API 36.1+/37 emulators where Espresso 3.6.1 crashes with
 *   NoSuchMethodException: InputManager.getInstance).
 * - Writes android/app/src/androidTest/java/com/gdotchat/app/DetoxTest.java.
 * - Does NOT touch network_security_config.xml (preserving plugins/with-gdot-tls-pinning.js)
 *   and does NOT weaken release builds.
 * Every transform is exported and idempotent.
 */
import fs from "node:fs";
import path from "node:path";
import configPlugins from "@expo/config-plugins";

const { withAppBuildGradle, withDangerousMod, withProjectBuildGradle } = configPlugins;

export const DETOX_MAVEN_MARKER = "// GDOT_DETOX_MAVEN";
export const DETOX_APP_MARKER = "// GDOT_DETOX_ANDROID_TEST";

export const DETOX_MAVEN_SNIPPET = "    " + DETOX_MAVEN_MARKER + "\n    maven { url \"$rootDir/../node_modules/detox/Detox-android\" }";

export const DETOX_TEST_JAVA = [
  "package com.gdotchat.app;",
  "",
  "import com.wix.detox.Detox;",
  "import com.wix.detox.config.DetoxConfig;",
  "",
  "import org.junit.Rule;",
  "import org.junit.Test;",
  "import org.junit.runner.RunWith;",
  "",
  "import androidx.test.ext.junit.runners.AndroidJUnit4;",
  "import androidx.test.filters.LargeTest;",
  "import androidx.test.rule.ActivityTestRule;",
  "",
  "@RunWith(AndroidJUnit4.class)",
  "@LargeTest",
  "public class DetoxTest {",
  "    @Rule",
  "    public ActivityTestRule<MainActivity> mActivityRule = new ActivityTestRule<>(MainActivity.class, false, false);",
  "",
  "    @Test",
  "    public void runDetoxTests() {",
  "        DetoxConfig detoxConfig = new DetoxConfig();",
  "        detoxConfig.idlePolicyConfig.masterTimeoutSec = 90;",
  "        detoxConfig.idlePolicyConfig.idleResourceTimeoutSec = 60;",
  "        detoxConfig.rnContextLoadTimeoutSec = (BuildConfig.DEBUG ? 180 : 60);",
  "",
  "        Detox.runTests(mActivityRule, detoxConfig);",
  "    }",
  "}",
  "",
].join("\n");

export const DETOX_ANDROID_TEST_BLOCK = [
  "",
  DETOX_APP_MARKER,
  "android {",
  "    defaultConfig {",
  "        testBuildType System.getProperty('testBuildType', 'debug')",
  "        testInstrumentationRunner 'androidx.test.runner.AndroidJUnitRunner'",
  "    }",
  "}",
  "",
  "configurations.matching { it.name.toLowerCase().contains('androidtest') }.all {",
  "    resolutionStrategy {",
  "        force 'androidx.test:core:1.7.0'",
  "        force 'androidx.test:runner:1.7.0'",
  "        force 'androidx.test:rules:1.7.0'",
  "        force 'androidx.test:monitor:1.8.0'",
  "        force 'androidx.test.ext:junit:1.3.0'",
  "        force 'androidx.test.espresso:espresso-core:3.7.0'",
  "    }",
  "}",
  "",
  "dependencies {",
  "    androidTestImplementation('com.wix:detox:+')",
  "    androidTestImplementation 'junit:junit:4.13.2'",
  "}",
  "",
].join("\n");


// The Expo dev-menu floating "Tools" button overlaps top-right header buttons
// (create-group-button on Chats, chat-room-info-button in a chat), so Detox taps opened the
// dev menu instead. Hide it in debug builds only; release builds have no dev menu.
export function hideDevMenuFab(manifest) {
  if (manifest.includes("EXDevMenuShowFloatingActionButton")) return manifest;
  return manifest.replace(
    /<application([^>]*?)\s*\/>/,
    '<application$1>\n        <meta-data android:name="EXDevMenuShowFloatingActionButton" android:value="false" />\n    </application>',
  );
}

export function patchProjectBuildGradle(src) {
  if (src.includes(DETOX_MAVEN_MARKER)) return src;
  const target = "allprojects {\n  repositories {";
  if (src.includes(target)) {
    return src.replace(target, target + "\n" + DETOX_MAVEN_SNIPPET);
  }
  const alt = "allprojects {\n    repositories {";
  if (src.includes(alt)) {
    return src.replace(alt, alt + "\n" + DETOX_MAVEN_SNIPPET);
  }
  return src + "\nallprojects {\n  repositories {\n" + DETOX_MAVEN_SNIPPET + "\n  }\n}\n";
}

export function patchAppBuildGradle(src) {
  if (src.includes(DETOX_APP_MARKER)) return src;
  return src.trimEnd() + "\n" + DETOX_ANDROID_TEST_BLOCK;
}

function withGdotDetox(config) {
  config = withProjectBuildGradle(config, (cfg) => {
    if (cfg.modResults.language === "groovy") {
      cfg.modResults.contents = patchProjectBuildGradle(cfg.modResults.contents);
    }
    return cfg;
  });

  config = withAppBuildGradle(config, (cfg) => {
    if (cfg.modResults.language === "groovy") {
      cfg.modResults.contents = patchAppBuildGradle(cfg.modResults.contents);
    }
    return cfg;
  });

  config = withDangerousMod(config, [
    "android",
    async (cfg) => {
      const testDir = path.join(
        cfg.modRequest.platformProjectRoot,
        "app/src/androidTest/java/com/gdotchat/app",
      );
      fs.mkdirSync(testDir, { recursive: true });
      fs.writeFileSync(path.join(testDir, "DetoxTest.java"), DETOX_TEST_JAVA, "utf8");
      return cfg;
    },
  ]);

  config = withDangerousMod(config, [
    "android",
    async (cfg) => {
      const manifestPath = path.join(cfg.modRequest.platformProjectRoot, "app/src/debug/AndroidManifest.xml");
      if (fs.existsSync(manifestPath)) {
        fs.writeFileSync(manifestPath, hideDevMenuFab(fs.readFileSync(manifestPath, "utf8")), "utf8");
      }
      return cfg;
    },
  ]);

  return config;
}

export default withGdotDetox;
