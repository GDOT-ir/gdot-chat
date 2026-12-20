import { describe, expect, it } from "vitest";
import {
  DETOX_APP_MARKER,
  DETOX_MAVEN_MARKER,
  DETOX_TEST_JAVA,
  patchAppBuildGradle,
  patchProjectBuildGradle,
} from "../../plugins/with-gdot-detox.js";

describe("plugins/with-gdot-detox", () => {
  it("injects Detox local Maven repo idempotently into project build.gradle", () => {
    const base = "allprojects {\n  repositories {\n    google()\n  }\n}\n";
    const once = patchProjectBuildGradle(base);
    expect(once).toContain(DETOX_MAVEN_MARKER);
    expect(once).toContain("node_modules/detox/Detox-android");
    expect(patchProjectBuildGradle(once)).toBe(once);
  });

  it("wires androidTest Detox dependencies and Espresso 3.7.0 forces idempotently", () => {
    const base = "android {\n  namespace 'com.gdotchat.app'\n}\n";
    const once = patchAppBuildGradle(base);
    expect(once).toContain(DETOX_APP_MARKER);
    expect(once).toContain("androidTestImplementation('com.wix:detox:+')");
    expect(once).toContain("force 'androidx.test.espresso:espresso-core:3.7.0'");
    expect(once).toContain("force 'androidx.test:core:1.7.0'");
    expect(once).toContain("it.name.toLowerCase().contains('androidtest')");
    expect(patchAppBuildGradle(once)).toBe(once);
  });

  it("targets com.gdotchat.app in DetoxTest.java", () => {
    expect(DETOX_TEST_JAVA).toContain("package com.gdotchat.app;");
    expect(DETOX_TEST_JAVA).toContain("ActivityTestRule<MainActivity>");
    expect(DETOX_TEST_JAVA).toContain("Detox.runTests(mActivityRule, detoxConfig);");
  });
});
