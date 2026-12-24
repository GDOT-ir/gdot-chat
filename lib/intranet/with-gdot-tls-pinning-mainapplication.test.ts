/**
 * TLS pinning config plugin: MainApplication patching.
 *
 * The Expo 58 / RN 0.88 MainApplication.kt template no longer contains
 * `import expo.modules.ReactNativeHostWrapper`, which the plugin used to anchor the
 * GdotTlsPinningInstaller import on. These tests pin down that the import is added without
 * depending on any specific Expo import, is never duplicated, and that the install call is never
 * written without its import.
 *
 * Every fixture is an in-memory string created by the test; nothing reads repo or android/ state.
 */
import { describe, expect, it } from "vitest";
import withGdotTlsPinning, {
  TLS_PINNING_IMPORT,
  TLS_PINNING_INSTALL_CALL,
  patchMainApplication,
} from "../../plugins/with-gdot-tls-pinning.js";

const IMPORT_LINE_RE = /^[ \t]*import[ \t]+expo\.modules\.gdottlspinning\.GdotTlsPinningInstaller[ \t]*;?[ \t]*$/;

function count(haystack: string, needle: string) {
  return haystack.split(needle).length - 1;
}
function importLines(src: string) {
  return src.split(/\r?\n/).filter((l) => IMPORT_LINE_RE.test(l)).length;
}

/** Current Expo SDK 58 / React Native 0.88 template (no ReactNativeHostWrapper import). */
function expo58Template(pkg = "com.example.fixture") {
  return [
    "package " + pkg,
    "",
    "import android.app.Application",
    "import android.content.res.Configuration",
    "",
    "import com.facebook.react.PackageList",
    "import com.facebook.react.ReactApplication",
    "import com.facebook.react.ReactNativeApplicationEntryPoint.loadReactNative",
    "import com.facebook.react.ReactPackage",
    "import com.facebook.react.ReactHost",
    "import com.facebook.react.common.ReleaseLevel",
    "import com.facebook.react.defaults.DefaultNewArchitectureEntryPoint",
    "",
    "import expo.modules.ApplicationLifecycleDispatcher",
    "import expo.modules.ExpoReactHostFactory",
    "",
    "class MainApplication : Application(), ReactApplication {",
    "",
    "  override val reactHost: ReactHost by lazy {",
    "    ExpoReactHostFactory.getDefaultReactHost(",
    "      context = applicationContext,",
    "      packageList = PackageList(this).packages",
    "    )",
    "  }",
    "",
    "  override fun onCreate() {",
    "    super.onCreate()",
    "    DefaultNewArchitectureEntryPoint.releaseLevel = ReleaseLevel.STABLE",
    "    loadReactNative(this)",
    "    ApplicationLifecycleDispatcher.onApplicationCreate(this)",
    "  }",
    "",
    "  override fun onConfigurationChanged(newConfig: Configuration) {",
    "    super.onConfigurationChanged(newConfig)",
    "    ApplicationLifecycleDispatcher.onConfigurationChanged(this, newConfig)",
    "  }",
    "}",
    "",
  ].join("\n");
}

/** Older Expo template that still imported ReactNativeHostWrapper. */
function oldTemplate() {
  return [
    "package com.example.oldfixture",
    "",
    "import android.app.Application",
    "import android.content.res.Configuration",
    "",
    "import com.facebook.react.PackageList",
    "import com.facebook.react.ReactApplication",
    "import com.facebook.react.ReactNativeHost",
    "import com.facebook.react.ReactPackage",
    "import com.facebook.react.defaults.DefaultNewArchitectureEntryPoint",
    "import com.facebook.react.defaults.DefaultReactNativeHost",
    "import com.facebook.soloader.SoLoader",
    "",
    "import expo.modules.ApplicationLifecycleDispatcher",
    "import expo.modules.ReactNativeHostWrapper",
    "",
    "class MainApplication : Application(), ReactApplication {",
    "  override fun onCreate() {",
    "    super.onCreate()",
    "    SoLoader.init(this, false)",
    "  }",
    "}",
    "",
  ].join("\n");
}

/** Minimal file with a package line and no imports at all. */
function noImportsTemplate() {
  return [
    "package com.example.noimports",
    "",
    "class MainApplication {",
    "  fun onCreate() {",
    "    super.onCreate()",
    "  }",
    "}",
    "",
  ].join("\n");
}

/** Asserts the core invariant: exactly one import and one call, and the import comes first. */
function expectWired(out: string) {
  expect(importLines(out)).toBe(1);
  expect(count(out, TLS_PINNING_INSTALL_CALL)).toBe(1);
  expect(out.indexOf(TLS_PINNING_IMPORT)).toBeLessThan(out.indexOf(TLS_PINNING_INSTALL_CALL));
  const lines = out.split(/\r?\n/);
  const superIdx = lines.findIndex((l) => l.trim() === "super.onCreate()" || l.trim() === "super.onCreate();");
  expect(superIdx).toBeGreaterThanOrEqual(0);
  expect(lines[superIdx + 1].trim()).toBe(TLS_PINNING_INSTALL_CALL);
}

describe("plugins/with-gdot-tls-pinning: patchMainApplication", () => {
  it("Expo 58 template: adds the import after the last import line and the call after super.onCreate()", () => {
    const src = expo58Template();
    expect(src).not.toContain("ReactNativeHostWrapper");
    const out = patchMainApplication(src);
    expectWired(out);
    const lines = out.split("\n");
    const idx = lines.indexOf(TLS_PINNING_IMPORT);
    expect(lines[idx - 1]).toBe("import expo.modules.ExpoReactHostFactory");
    expect(lines[idx + 1]).toBe("");
  });

  it("old template with ReactNativeHostWrapper: still adds the import exactly once", () => {
    const out = patchMainApplication(oldTemplate());
    expectWired(out);
    const lines = out.split("\n");
    expect(lines[lines.indexOf(TLS_PINNING_IMPORT) - 1]).toBe("import expo.modules.ReactNativeHostWrapper");
  });

  it("file with no imports: inserts the import right after the package line", () => {
    const out = patchMainApplication(noImportsTemplate());
    expectWired(out);
    const lines = out.split("\n");
    expect(lines[0]).toBe("package com.example.noimports");
    expect(lines[1]).toBe(TLS_PINNING_IMPORT);
  });

  it("repairs a half-patched file that has the call but no import (the reported broken state)", () => {
    const broken = expo58Template().replace("super.onCreate()", "super.onCreate()\n    " + TLS_PINNING_INSTALL_CALL);
    expect(broken).toContain(TLS_PINNING_INSTALL_CALL);
    expect(importLines(broken)).toBe(0);
    expectWired(patchMainApplication(broken));
  });

  it("adds the call when only the import is already present", () => {
    const importOnly = expo58Template().replace(
      "import expo.modules.ExpoReactHostFactory",
      "import expo.modules.ExpoReactHostFactory\n" + TLS_PINNING_IMPORT,
    );
    expectWired(patchMainApplication(importOnly));
  });

  it("is idempotent on a second and third run", () => {
    for (const src of [expo58Template(), oldTemplate(), noImportsTemplate()]) {
      const once = patchMainApplication(src);
      const twice = patchMainApplication(once);
      expect(twice).toBe(once);
      expect(patchMainApplication(twice)).toBe(once);
      expectWired(twice);
    }
  });

  it("never adds a duplicate import, and removes pre-existing duplicate imports", () => {
    const dup = expo58Template().replace(
      "import expo.modules.ExpoReactHostFactory",
      "import expo.modules.ExpoReactHostFactory\n" + TLS_PINNING_IMPORT + "\n" + TLS_PINNING_IMPORT,
    );
    expect(importLines(dup)).toBe(2);
    const out = patchMainApplication(dup);
    expectWired(out);
    expect(importLines(patchMainApplication(out))).toBe(1);
  });

  it("does not duplicate an existing install call", () => {
    const once = patchMainApplication(expo58Template());
    expect(count(patchMainApplication(once), TLS_PINNING_INSTALL_CALL)).toBe(1);
  });

  it("places the import before its use for several package names", () => {
    for (const pkg of ["com.gdotchat.app", "org.example.a", "io.fixture.deep.pkg"]) {
      const out = patchMainApplication(expo58Template(pkg));
      expect(out.startsWith("package " + pkg)).toBe(true);
      expectWired(out);
    }
  });

  it("preserves indentation of super.onCreate() and CRLF line endings", () => {
    const crlf = expo58Template().replace(/\n/g, "\r\n");
    const out = patchMainApplication(crlf);
    expectWired(out);
    expect(out).toContain("\r\n    " + TLS_PINNING_INSTALL_CALL + "\r\n");
    expect(out.split("\n").every((l, i, arr) => i === arr.length - 1 || l.endsWith("\r"))).toBe(true);
  });

  it("supports a Java-style MainApplication (semicolons)", () => {
    const java = [
      "package com.example.javafixture;",
      "",
      "import android.app.Application;",
      "import com.facebook.react.ReactApplication;",
      "",
      "public class MainApplication extends Application implements ReactApplication {",
      "  @Override",
      "  public void onCreate() {",
      "    super.onCreate();",
      "  }",
      "}",
      "",
    ].join("\n");
    const out = patchMainApplication(java);
    expectWired(out);
    expect(out).toContain(TLS_PINNING_IMPORT + ";");
  });

  it("throws a clear error when super.onCreate() is missing, and does not return partial output", () => {
    const src = expo58Template().replace("    super.onCreate()\n", "");
    expect(() => patchMainApplication(src)).toThrow(/super\.onCreate\(\)/);
  });

  it("throws a clear error when the package line is missing", () => {
    const src = expo58Template().replace(/^package .*\n/, "");
    expect(() => patchMainApplication(src)).toThrow(/package/);
  });

  it("throws when both anchors are missing and when the source is not a string", () => {
    expect(() => patchMainApplication("class X {}\n")).toThrow(/with-gdot-tls-pinning/);
    expect(() => patchMainApplication(undefined as unknown as string)).toThrow(/not a string/);
  });

  it("invariant: whenever the call is present, the import is present exactly once", () => {
    const fixtures = [
      expo58Template(),
      oldTemplate(),
      noImportsTemplate(),
      expo58Template().replace("super.onCreate()", "super.onCreate()\n    " + TLS_PINNING_INSTALL_CALL),
      patchMainApplication(expo58Template()),
    ];
    for (const src of fixtures) {
      const out = patchMainApplication(src);
      if (out.includes(TLS_PINNING_INSTALL_CALL)) {
        expect(importLines(out)).toBe(1);
      }
      expectWired(out);
    }
  });

  it("the withMainApplication mod uses patchMainApplication", async () => {
    const config = withGdotTlsPinning({ name: "tls-fixture", slug: "tls-fixture" });
    const mods = (config.mods?.android ?? {}) as Record<string, (cfg: unknown) => Promise<{ modResults: { contents: string } }>>;
    expect(typeof mods.mainApplication).toBe("function");
    const result = await mods.mainApplication({
      ...config,
      modResults: { contents: expo58Template(), language: "kt", path: "MainApplication.kt" },
      modRequest: { projectRoot: "/nonexistent-fixture", platformProjectRoot: "/nonexistent-fixture/android", platform: "android", modName: "mainApplication", introspect: true },
    });
    expectWired(result.modResults.contents);
  });
});
