import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { requireGeneratedPathOrSkipLocally } from "@/lib/test/ci-env-guard";

const REPO_ROOT = path.resolve(__dirname, "../..");

const RUNTIME_DIRS = ["app", "components", "constants", "hooks", "lib", "modules", "plugins", "stores"];
const RUNTIME_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".kt", ".java", ".swift", ".xml"]);

const BANNED_PACKAGES = [
  "expo-updates",
  "@sentry/react-native",
  "@sentry/core",
  "firebase",
  "@react-native-firebase/app",
  "@react-native-firebase/messaging",
  "@amplitude/analytics-react-native",
  "mixpanel-react-native",
  "@bugsnag/react-native",
];

const BANNED_RUNTIME_PATTERNS = [
  /fonts\.googleapis\.com/i,
  /fonts\.gstatic\.com/i,
  /cdn\.jsdelivr\.net/i,
  /unpkg\.com/i,
  /sentry\.io/i,
  /api\.mixpanel\.com/i,
  /api\.amplitude\.com/i,
];

const ALLOWED_URL_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "10.0.2.2",
  "192.168.x.x",
  "example.org",
  "chat.example.org",
  "example.com",
  "schemas.android.com",
  "schemas.openxmlformats.org",
  "ns.adobe.com",
  "www.w3.org",
]);

// Build-time-only Maven repository hosts written by the Expo config plugin
// plugins/with-gdot-maven-repos.js into the generated android/build.gradle. They are
// used by Gradle to download dependencies and are never contacted by the running app,
// so they are allowed in that one plugin file only.
const BUILD_TIME_MAVEN_URL_HOSTS: Record<string, ReadonlySet<string>> = {
  [path.join("plugins", "with-gdot-maven-repos.js")]: new Set(["www.jitpack.io", "build-artifacts.signal.org"]),
};

// User-initiated external links (never contacted automatically by the running app).
const USER_LINK_URL_HOSTS: Record<string, ReadonlySet<string>> = {
  [path.join("lib", "legal", "legal-config.ts")]: new Set(["github.com"]),
};

function isAllowedHost(rel: string, host: string): boolean {
  if (ALLOWED_URL_HOSTS.has(host)) return true;
  return BUILD_TIME_MAVEN_URL_HOSTS[rel]?.has(host) ?? USER_LINK_URL_HOSTS[rel]?.has(host) ?? false;
}

function walkRuntimeFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (
        entry.name === "node_modules" ||
        entry.name === "build" ||
        entry.name === "dist" ||
        entry.name === ".gradle" ||
        ((entry.name === "test" || entry.name === "ios-smoke") && full.includes(path.join("modules", ""))) ||
        full.endsWith(path.join("lib", "test"))
      ) {
        continue;
      }
      walkRuntimeFiles(full, out);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name);
      if (!RUNTIME_EXTS.has(ext)) continue;
      if (entry.name.includes(".test.") || entry.name.endsWith(".server-e2e.test.ts")) continue;
      out.push(full);
    }
  }
  return out;
}

function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

describe("Round 5 static outbound dependency & release hygiene audit", () => {
  it("contains zero hardcoded external runtime URLs or analytics/CDN references in runtime source", () => {
    const violations: string[] = [];
    const urlRegex = /https?:\/\/([a-zA-Z0-9.-]+)/g;

    for (const relDir of RUNTIME_DIRS) {
      const files = walkRuntimeFiles(path.join(REPO_ROOT, relDir));
      for (const file of files) {
        const rel = path.relative(REPO_ROOT, file);
        const raw = fs.readFileSync(file, "utf8");
        const stripped = stripComments(raw);

        for (const banned of BANNED_RUNTIME_PATTERNS) {
          if (banned.test(stripped)) {
            violations.push(`${rel}: matched banned external pattern ${banned}`);
          }
        }

        let m: RegExpExecArray | null;
        urlRegex.lastIndex = 0;
        while ((m = urlRegex.exec(stripped)) !== null) {
          const host = m[1].toLowerCase().replace(/\.+$/, "");
          if (host && !isAllowedHost(rel, host)) {
            violations.push(`${rel}: unexpected hardcoded external URL host "${host}"`);
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("package.json has no banned third-party telemetry, crash, push, or cloud-update dependencies", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    const deps = Object.keys(pkg.dependencies ?? {});
    for (const banned of BANNED_PACKAGES) {
      expect(deps).not.toContain(banned);
    }
  });

  it("app.json and eas.json are configured for local intranet builds with no remote EAS tie-ins", () => {
    const appJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "app.json"), "utf8")) as {
      expo: {
        android?: { usesCleartextTraffic?: boolean };
        plugins?: unknown[];
        extra?: { eas?: unknown };
        updates?: { url?: string };
      };
    };
    expect(appJson.expo.android?.usesCleartextTraffic).toBe(false);
    expect(appJson.expo.plugins).toContain("./plugins/with-gdot-tls-pinning");
    expect(appJson.expo.plugins).toContain("./plugins/with-gdot-intranet");
    expect(appJson.expo.extra?.eas).toBeUndefined();
    expect(appJson.expo.updates?.url).toBeUndefined();

    const easJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "eas.json"), "utf8")) as {
      cli?: { appVersionSource?: string };
      build?: { production?: { autoIncrement?: boolean } };
    };
    expect(easJson.cli?.appVersionSource).not.toBe("remote");
    expect(easJson.build?.production?.autoIncrement).toBeUndefined();
  });

  it(".gitignore blocks keystores and private key material", () => {
    const gi = fs.readFileSync(path.join(REPO_ROOT, ".gitignore"), "utf8").split(/\r?\n/);
    for (const pat of ["*.keystore", "*.jks", "*.p12", "*.pfx", "*.pem", "*.key"]) {
      expect(gi).toContain(pat);
    }
  });

  it("local AndroidManifest.xml (when prebuilt) disables Auto Backup, strips expo.modules.updates, and keeps the scoped FileProvider in the intranet flavor only", () => {
    const manifestPath = path.join(REPO_ROOT, "android/app/src/main/AndroidManifest.xml");
    if (!requireGeneratedPathOrSkipLocally(manifestPath, "generated android/ project (AndroidManifest.xml)")) return;
    const xml = fs.readFileSync(manifestPath, "utf8");
    expect(xml).toContain('android:allowBackup="false"');
    expect(xml).not.toContain('android:allowBackup="true"');
    expect(xml).not.toContain("expo.modules.updates.");
    expect(xml).not.toContain("@xml/gdot_update_file_paths");
    expect(xml).not.toContain("REQUEST_INSTALL_PACKAGES");
    const intranet = fs.readFileSync(path.join(REPO_ROOT, "android/app/src/intranet/AndroidManifest.xml"), "utf8");
    expect(intranet).toContain("androidx.core.content.FileProvider");
    expect(intranet).toContain("@xml/gdot_update_file_paths");
  });

  it("local android/app/build.gradle (when prebuilt) does not sign release builds with debug.keystore", () => {
    const gradlePath = path.join(REPO_ROOT, "android/app/build.gradle");
    if (!requireGeneratedPathOrSkipLocally(gradlePath, "generated android/ project (app/build.gradle)")) return;
    const gradle = fs.readFileSync(gradlePath, "utf8");
    expect(gradle).toContain("// GDOT_RELEASE_SIGNING_CONFIGURED");
    expect(gradle).toContain("signingConfig signingConfigs.release");
    const releaseIdx = gradle.indexOf("release {");
    expect(releaseIdx).toBeGreaterThan(-1);
    const releaseBlock = gradle.slice(releaseIdx, gradle.indexOf("}", releaseIdx));
    expect(releaseBlock).not.toContain("signingConfigs.debug");
  });
});
