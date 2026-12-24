/**
 * Expo config plugin for Round 4 native TLS pinning:
 * - Writes android/app/src/main/res/xml/network_security_config.xml (SEC-29: strictly HTTPS-only,
 *   system CAs only; this file is bundled into release builds).
 * - Writes the debug-only config (user-CA <debug-overrides> + loopback cleartext for localhost,
 *   127.0.0.1 and 10.0.2.2) to android/app/src/debug/res/xml/ and src/debugOptimized/res/xml/, which
 *   override the main resource only in debug / debugOptimized builds (SEC-29).
 * - Adds android:networkSecurityConfig="@xml/network_security_config" to AndroidManifest.xml.
 * - Wires GdotTlsPinningInstaller.install() into MainApplication.kt onCreate().
 */
import fs from "node:fs";
import path from "node:path";
import configPlugins from "@expo/config-plugins";

const { withAndroidManifest, withDangerousMod, withMainApplication } = configPlugins;

/**
 * SEC-29: release / main config. HTTPS only, system CAs only. No loopback cleartext and no
 * user-CA debug overrides, so production builds never permit unencrypted HTTP.
 */
export const MAIN_NETWORK_SECURITY_XML = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <!-- Release builds: HTTPS only, system CAs only (user CAs blocked; pinned hosts further restricted by OkHttp). -->
  <base-config cleartextTrafficPermitted="false">
    <trust-anchors>
      <certificates src="system" />
    </trust-anchors>
  </base-config>
</network-security-config>
`;

/**
 * SEC-29: debug-only config, written to src/debug and src/debugOptimized so Android's resource
 * merger uses it only for debuggable variants. Allows local dev HTTP (e.g. port 5066) and the
 * Metro bundler on loopback hosts, and trusts user-installed CAs for local proxies.
 */
export const DEBUG_NETWORK_SECURITY_XML = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <!-- Debug builds only: HTTPS by default; loopback cleartext is allowed below for local development. -->
  <base-config cleartextTrafficPermitted="false">
    <trust-anchors>
      <certificates src="system" />
    </trust-anchors>
  </base-config>
  <!-- Debug builds only: trust user-installed CAs (e.g. local HTTPS proxies). -->
  <debug-overrides>
    <trust-anchors>
      <certificates src="system" />
      <certificates src="user" />
    </trust-anchors>
  </debug-overrides>
  <!-- Debug builds only: allow local dev HTTP (e.g. port 5066) and Metro bundler. -->
  <domain-config cleartextTrafficPermitted="true">
    <domain includeSubdomains="false">localhost</domain>
    <domain includeSubdomains="false">127.0.0.1</domain>
    <domain includeSubdomains="false">10.0.2.2</domain>
  </domain-config>
</network-security-config>
`;

/**
 * Debuggable source sets that override src/main resources. React Native also creates a
 * "debugOptimized" build type (initWith debug, debuggable, loads JS from Metro), which reads
 * src/debugOptimized rather than src/debug.
 */
export const DEBUG_SOURCE_SETS = ["debug", "debugOptimized"];

/** Fully qualified Kotlin import of the native TLS pinning installer. */
export const TLS_PINNING_IMPORT = "import expo.modules.gdottlspinning.GdotTlsPinningInstaller";
/** Install call inserted into MainApplication.onCreate(). */
export const TLS_PINNING_INSTALL_CALL = "GdotTlsPinningInstaller.install()";

const PACKAGE_LINE = /^[ \t]*package[ \t]+[\w.]+[ \t]*;?[ \t]*$/;
const IMPORT_LINE = /^[ \t]*import[ \t]+\S/;
const SUPER_ON_CREATE = /^([ \t]*)super\.onCreate\(\)[ \t]*;?[ \t]*$/;
const TLS_IMPORT_LINE = /^[ \t]*import[ \t]+expo\.modules\.gdottlspinning\.GdotTlsPinningInstaller[ \t]*;?[ \t]*$/;

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1;
}

/**
 * Pure patch of MainApplication source (Kotlin or Java).
 *
 * - Ensures `${TLS_PINNING_IMPORT}` is present exactly once. It is inserted after the last
 *   top-level `import ` line, or right after the `package` line when the file has no imports.
 *   No specific Expo/React Native import is required, so the patch survives template changes
 *   (e.g. Expo 58 / RN 0.88 dropped `import expo.modules.ReactNativeHostWrapper`).
 * - Ensures `${TLS_PINNING_INSTALL_CALL}` is present exactly once, directly after `super.onCreate()`.
 * - Idempotent: patching an already patched file returns it unchanged.
 * - Throws a clear error (instead of silently writing a half-patched file) when the
 *   `package` line or `super.onCreate()` cannot be found, when the source is not a string,
 *   or when the result would contain the call without its import.
 */
export function patchMainApplication(src) {
  if (typeof src !== "string") {
    throw new Error(
      "[with-gdot-tls-pinning] MainApplication source is not a string; cannot wire " + TLS_PINNING_INSTALL_CALL + ".",
    );
  }
  const eol = src.includes("\r\n") ? "\r\n" : "\n";
  let lines = src.split(/\r?\n/);

  const packageIdx = lines.findIndex((line) => PACKAGE_LINE.test(line));
  if (packageIdx === -1) {
    throw new Error(
      "[with-gdot-tls-pinning] Could not find the 'package' line in MainApplication; refusing to add " +
        TLS_PINNING_INSTALL_CALL +
        " without its import.",
    );
  }
  if (!lines.some((line) => SUPER_ON_CREATE.test(line))) {
    throw new Error(
      "[with-gdot-tls-pinning] Could not find 'super.onCreate()' in MainApplication; cannot insert " +
        TLS_PINNING_INSTALL_CALL +
        ".",
    );
  }

  // 1. Import: drop duplicates, then add it if missing.
  let seenImport = false;
  lines = lines.filter((line) => {
    if (!TLS_IMPORT_LINE.test(line)) return true;
    if (seenImport) return false;
    seenImport = true;
    return true;
  });
  if (!seenImport) {
    let lastImportIdx = -1;
    for (let i = packageIdx + 1; i < lines.length; i++) {
      if (IMPORT_LINE.test(lines[i])) lastImportIdx = i;
    }
    const insertAt = lastImportIdx === -1 ? packageIdx + 1 : lastImportIdx + 1;
    // Keep the file's own import style (Java templates end imports with ';').
    const semi = lastImportIdx !== -1 && /;\s*$/.test(lines[lastImportIdx]) ? ";" : "";
    lines.splice(insertAt, 0, TLS_PINNING_IMPORT + semi);
  }

  // 2. Install call directly after super.onCreate().
  if (countOccurrences(lines.join("\n"), TLS_PINNING_INSTALL_CALL) === 0) {
    const superIdx = lines.findIndex((line) => SUPER_ON_CREATE.test(line));
    const indent = lines[superIdx].match(SUPER_ON_CREATE)[1];
    lines.splice(superIdx + 1, 0, indent + TLS_PINNING_INSTALL_CALL);
  }

  const out = lines.join(eol);

  // 3. Invariant: the call is never present without its import, and neither is duplicated.
  const finalCalls = countOccurrences(out, TLS_PINNING_INSTALL_CALL);
  const finalImports = out.split(/\r?\n/).filter((line) => TLS_IMPORT_LINE.test(line)).length;
  if (finalImports !== 1 || finalCalls !== 1) {
    throw new Error(
      "[with-gdot-tls-pinning] Unexpected MainApplication state after patching (imports=" +
        finalImports +
        ", install calls=" +
        finalCalls +
        "); expected exactly one of each.",
    );
  }
  if (out.indexOf(TLS_PINNING_IMPORT) > out.indexOf(TLS_PINNING_INSTALL_CALL)) {
    throw new Error("[with-gdot-tls-pinning] TLS pinning import would appear after its use in MainApplication.");
  }
  return out;
}

function withGdotTlsPinning(config) {
  config = withDangerousMod(config, [
    "android",
    async (cfg) => {
      const appSrc = path.join(cfg.modRequest.platformProjectRoot, "app/src");
      const xmlDir = path.join(appSrc, "main/res/xml");
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(path.join(xmlDir, "network_security_config.xml"), MAIN_NETWORK_SECURITY_XML, "utf8");
      // SEC-29: loopback cleartext + user CAs only in debuggable source sets.
      for (const sourceSet of DEBUG_SOURCE_SETS) {
        const debugXmlDir = path.join(appSrc, sourceSet, "res/xml");
        fs.mkdirSync(debugXmlDir, { recursive: true });
        fs.writeFileSync(path.join(debugXmlDir, "network_security_config.xml"), DEBUG_NETWORK_SECURITY_XML, "utf8");
      }
      return cfg;
    },
  ]);

  config = withAndroidManifest(config, (cfg) => {
    const app = cfg.modResults.manifest.application?.[0];
    if (app && app.$) {
      app.$["android:networkSecurityConfig"] = "@xml/network_security_config";
    }
    return cfg;
  });

  config = withMainApplication(config, (cfg) => {
    cfg.modResults.contents = patchMainApplication(cfg.modResults.contents);
    return cfg;
  });

  return config;
}

export default withGdotTlsPinning;
