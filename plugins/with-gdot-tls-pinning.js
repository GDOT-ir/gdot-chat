/**
 * Expo config plugin for Round 4 native TLS pinning:
 * - Writes android/app/src/main/res/xml/network_security_config.xml (blocks cleartext HTTP and
 *   user-installed CAs in release builds; allows cleartext in debug builds only).
 * - Adds android:networkSecurityConfig="@xml/network_security_config" to AndroidManifest.xml.
 * - Wires GdotTlsPinningInstaller.install() into MainApplication.kt onCreate().
 */
import fs from "node:fs";
import path from "node:path";
import configPlugins from "@expo/config-plugins";

const { withAndroidManifest, withDangerousMod, withMainApplication } = configPlugins;

const NETWORK_SECURITY_XML = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <!-- Release builds: HTTPS only, system CAs only (user CAs blocked; pinned hosts further restricted by OkHttp). -->
  <base-config cleartextTrafficPermitted="false">
    <trust-anchors>
      <certificates src="system" />
    </trust-anchors>
  </base-config>
  <!-- Debug builds only: allow local dev HTTP (e.g. port 5066) and Metro bundler. -->
  <debug-overrides>
    <trust-anchors>
      <certificates src="system" />
      <certificates src="user" />
    </trust-anchors>
  </debug-overrides>
  <domain-config cleartextTrafficPermitted="true">
    <domain includeSubdomains="false">localhost</domain>
    <domain includeSubdomains="false">127.0.0.1</domain>
    <domain includeSubdomains="false">10.0.2.2</domain>
  </domain-config>
</network-security-config>
`;

function withGdotTlsPinning(config) {
  config = withDangerousMod(config, [
    "android",
    async (cfg) => {
      const xmlDir = path.join(cfg.modRequest.platformProjectRoot, "app/src/main/res/xml");
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(path.join(xmlDir, "network_security_config.xml"), NETWORK_SECURITY_XML, "utf8");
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
