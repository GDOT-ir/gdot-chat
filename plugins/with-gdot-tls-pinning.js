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
    let src = cfg.modResults.contents;
    if (!src.includes("expo.modules.gdottlspinning.GdotTlsPinningInstaller")) {
      src = src.replace(
        "import expo.modules.ReactNativeHostWrapper",
        "import expo.modules.ReactNativeHostWrapper\nimport expo.modules.gdottlspinning.GdotTlsPinningInstaller",
      );
    }
    if (!src.includes("GdotTlsPinningInstaller.install()")) {
      src = src.replace(
        "super.onCreate()",
        "super.onCreate()\n    GdotTlsPinningInstaller.install()",
      );
    }
    cfg.modResults.contents = src;
    return cfg;
  });

  return config;
}

export default withGdotTlsPinning;
