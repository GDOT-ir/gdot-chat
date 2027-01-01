/**
 * SEC-29: Android manifest + network security hardening.
 * - Legacy READ/WRITE_EXTERNAL_STORAGE bounded with android:maxSdkVersion (32 / 28).
 * - REQUEST_IGNORE_BATTERY_OPTIMIZATIONS only in the intranet flavor manifest, never in src/main.
 * - Loopback cleartext HTTP only in debuggable source sets (src/debug, src/debugOptimized);
 *   src/main network_security_config.xml (bundled into release builds) is strictly HTTPS-only.
 *
 * All fixtures are created in-memory or in a fresh temp directory; nothing depends on repo state
 * except the optional check of the locally generated (gitignored) android/ project.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { requireGeneratedPathOrSkipLocally } from "@/lib/test/ci-env-guard";
import {
  INTRANET_MANIFEST_XML,
  MAIN_MANIFEST_FORBIDDEN_PERMISSIONS,
  REQUIRED_PERMISSIONS,
  STORAGE_PERMISSION_MAX_SDK,
  patchAndroidManifest,
} from "../../plugins/with-gdot-intranet.js";
import withGdotTlsPinning, {
  DEBUG_NETWORK_SECURITY_XML,
  DEBUG_SOURCE_SETS,
  MAIN_NETWORK_SECURITY_XML,
} from "../../plugins/with-gdot-tls-pinning.js";


const READ = "android.permission.READ_EXTERNAL_STORAGE";
const WRITE = "android.permission.WRITE_EXTERNAL_STORAGE";
const BATTERY = "android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS";

type Perm = { $: Record<string, string> };
type Manifest = { "uses-permission"?: Perm[]; application?: { $: Record<string, string> }[] };

const perm = (name: string, attrs: Record<string, string> = {}): Perm => ({ $: { "android:name": name, ...attrs } });

function findPerms(manifest: Manifest, name: string): Perm[] {
  return (manifest["uses-permission"] ?? []).filter((p) => p && p.$ && p.$["android:name"] === name);
}

function usesPermissionsInXml(xml: string): { name: string; maxSdk: string | null }[] {
  const out: { name: string; maxSdk: string | null }[] = [];
  for (const m of xml.matchAll(/<uses-permission\b([^>]*)\/?>/g)) {
    const attrs = m[1];
    const name = attrs.match(/android:name="([^"]+)"/)?.[1];
    if (!name) continue;
    const maxSdk = attrs.match(/android:maxSdkVersion="([^"]+)"/)?.[1] ?? null;
    out.push({ name, maxSdk });
  }
  return out;
}

function stripXmlComments(xml: string): string {
  return xml.replace(/<!--[\s\S]*?-->/g, "");
}

describe("SEC-29 plugins/with-gdot-intranet: storage permission bounds", () => {
  it("declares the documented bounds", () => {
    expect(STORAGE_PERMISSION_MAX_SDK).toEqual({ [READ]: "32", [WRITE]: "28" });
  });

  it("adds maxSdkVersion when missing", () => {
    const manifest: Manifest = { "uses-permission": [perm("android.permission.INTERNET"), perm(READ), perm(WRITE)] };
    patchAndroidManifest(manifest);
    expect(findPerms(manifest, READ).map((p) => p.$["android:maxSdkVersion"])).toEqual(["32"]);
    expect(findPerms(manifest, WRITE).map((p) => p.$["android:maxSdkVersion"])).toEqual(["28"]);
    expect(findPerms(manifest, "android.permission.INTERNET")[0].$["android:maxSdkVersion"]).toBeUndefined();
  });

  it("lowers a bound that is higher than the SEC-29 limit", () => {
    const manifest: Manifest = {
      "uses-permission": [perm(READ, { "android:maxSdkVersion": "34" }), perm(WRITE, { "android:maxSdkVersion": "32" })],
    };
    patchAndroidManifest(manifest);
    expect(findPerms(manifest, READ)[0].$["android:maxSdkVersion"]).toBe("32");
    expect(findPerms(manifest, WRITE)[0].$["android:maxSdkVersion"]).toBe("28");
  });

  it("keeps an existing bound that is already stricter", () => {
    const manifest: Manifest = {
      "uses-permission": [perm(READ, { "android:maxSdkVersion": "29" }), perm(WRITE, { "android:maxSdkVersion": "28" })],
    };
    patchAndroidManifest(manifest);
    expect(findPerms(manifest, READ)[0].$["android:maxSdkVersion"]).toBe("29");
    expect(findPerms(manifest, WRITE)[0].$["android:maxSdkVersion"]).toBe("28");
  });

  it("replaces a non-numeric bound and bounds every duplicate entry", () => {
    const manifest: Manifest = {
      "uses-permission": [perm(WRITE, { "android:maxSdkVersion": "abc" }), perm(READ), perm(READ, { "android:maxSdkVersion": "99" })],
    };
    patchAndroidManifest(manifest);
    expect(findPerms(manifest, WRITE)[0].$["android:maxSdkVersion"]).toBe("28");
    for (const p of findPerms(manifest, READ)) {
      expect(Number(p.$["android:maxSdkVersion"])).toBeLessThanOrEqual(32);
    }
  });

  it("marks bounded storage permissions with tools:node=replace so library declarations cannot strip the bound", () => {
    const manifest: Manifest = {
      "uses-permission": [perm("android.permission.INTERNET"), perm(READ), perm(WRITE, { "android:maxSdkVersion": "20" })],
    };
    patchAndroidManifest(manifest);
    expect(findPerms(manifest, READ)[0].$["tools:node"]).toBe("replace");
    expect(findPerms(manifest, WRITE)[0].$["tools:node"]).toBe("replace");
    expect(findPerms(manifest, "android.permission.INTERNET")[0].$["tools:node"]).toBeUndefined();
  });

  it("never adds storage permissions that are not present, and is idempotent", () => {
    const manifest: Manifest = { "uses-permission": [perm("android.permission.INTERNET")] };
    patchAndroidManifest(manifest);
    expect(findPerms(manifest, READ)).toHaveLength(0);
    expect(findPerms(manifest, WRITE)).toHaveLength(0);

    const withStorage: Manifest = { "uses-permission": [perm(READ), perm(WRITE)] };
    patchAndroidManifest(withStorage);
    const once = JSON.stringify(withStorage);
    patchAndroidManifest(withStorage);
    expect(JSON.stringify(withStorage)).toBe(once);
  });

  it("tolerates a manifest without uses-permission and malformed entries", () => {
    const empty: Manifest = {};
    expect(() => patchAndroidManifest(empty)).not.toThrow();
    const malformed = { "uses-permission": [null, {}, { $: {} }, perm(READ)] } as unknown as Manifest;
    expect(() => patchAndroidManifest(malformed)).not.toThrow();
    expect(findPerms(malformed, READ)[0].$["android:maxSdkVersion"]).toBe("32");
  });
});

describe("SEC-29 plugins/with-gdot-intranet: battery-optimization permission is intranet-only", () => {
  it("is forbidden in the main manifest and no longer a required main permission", () => {
    expect(MAIN_MANIFEST_FORBIDDEN_PERMISSIONS).toContain(BATTERY);
    expect(REQUIRED_PERMISSIONS).not.toContain(BATTERY);
  });

  it("strips REQUEST_IGNORE_BATTERY_OPTIMIZATIONS from the main manifest (idempotent) and keeps other required permissions", () => {
    const manifest: Manifest = {
      "uses-permission": [perm("android.permission.INTERNET"), perm(BATTERY), perm(BATTERY)],
    };
    patchAndroidManifest(manifest);
    patchAndroidManifest(manifest);
    const names = (manifest["uses-permission"] ?? []).map((p) => p.$["android:name"]);
    expect(names).not.toContain(BATTERY);
    for (const required of REQUIRED_PERMISSIONS) {
      expect(names.filter((n) => n === required)).toHaveLength(1);
    }
  });

  it("declares REQUEST_IGNORE_BATTERY_OPTIMIZATIONS in the intranet flavor manifest only", () => {
    const intranet = usesPermissionsInXml(INTRANET_MANIFEST_XML).map((p) => p.name);
    expect(intranet).toContain(BATTERY);
    expect(intranet).toContain("android.permission.REQUEST_INSTALL_PACKAGES");
    expect(intranet.filter((n) => n === BATTERY)).toHaveLength(1);
  });
});

describe("SEC-29 plugins/with-gdot-tls-pinning: loopback cleartext is debug-only", () => {
  it("main (release) config is strictly HTTPS-only with system CAs only", () => {
    const xml = stripXmlComments(MAIN_NETWORK_SECURITY_XML);
    expect(xml).toContain('<base-config cleartextTrafficPermitted="false">');
    expect(xml).not.toMatch(/cleartextTrafficPermitted="true"/);
    expect(xml).not.toContain("<domain-config");
    expect(xml).not.toContain("<debug-overrides");
    expect(xml).not.toContain('src="user"');
    for (const host of ["localhost", "127.0.0.1", "10.0.2.2"]) {
      expect(xml).not.toContain(">" + host + "<");
    }
  });

  it("debug config keeps HTTPS default, trusts user CAs via debug-overrides, and allows loopback cleartext", () => {
    const xml = stripXmlComments(DEBUG_NETWORK_SECURITY_XML);
    expect(xml).toContain('<base-config cleartextTrafficPermitted="false">');
    const overrides = xml.match(/<debug-overrides>([\s\S]*?)<\/debug-overrides>/);
    expect(overrides).not.toBeNull();
    expect(overrides![1]).toContain('<certificates src="user" />');
    const domain = xml.match(/<domain-config cleartextTrafficPermitted="true">([\s\S]*?)<\/domain-config>/);
    expect(domain).not.toBeNull();
    for (const host of ["localhost", "127.0.0.1", "10.0.2.2"]) {
      expect(domain![1]).toContain(">" + host + "<");
    }
    // Exactly one cleartext allowance, and only for the three loopback hosts.
    expect(xml.match(/cleartextTrafficPermitted="true"/g)).toHaveLength(1);
    expect(domain![1].match(/<domain\b/g)).toHaveLength(3);
  });

  it("targets the debuggable source sets", () => {
    expect(DEBUG_SOURCE_SETS).toContain("debug");
    expect(DEBUG_SOURCE_SETS).not.toContain("main");
    expect(DEBUG_SOURCE_SETS).not.toContain("release");
    expect(DEBUG_SOURCE_SETS).not.toContain("intranet");
    expect(DEBUG_SOURCE_SETS).not.toContain("play");
  });

  const tmpDirs: string[] = [];
  afterEach(() => {
    while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  });

  it("dangerous mod writes the main config to src/main and the debug config to each debuggable source set", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gdot-sec29-"));
    tmpDirs.push(projectRoot);
    const platformProjectRoot = path.join(projectRoot, "android");
    fs.mkdirSync(path.join(platformProjectRoot, "app/src/main"), { recursive: true });

    const config = withGdotTlsPinning({ name: "sec29-fixture", slug: "sec29-fixture" });
    const mods = (config.mods?.android ?? {}) as Record<string, (cfg: unknown) => Promise<unknown>>;
    expect(typeof mods.dangerous).toBe("function");
    await mods.dangerous({
      ...config,
      modResults: {},
      modRequest: {
        projectRoot,
        platformProjectRoot,
        platform: "android",
        modName: "dangerous",
        introspect: false,
      },
    });

    const readXml = (rel: string) => fs.readFileSync(path.join(platformProjectRoot, "app/src", rel), "utf8");
    expect(readXml("main/res/xml/network_security_config.xml")).toBe(MAIN_NETWORK_SECURITY_XML);
    for (const sourceSet of DEBUG_SOURCE_SETS) {
      expect(readXml(sourceSet + "/res/xml/network_security_config.xml")).toBe(DEBUG_NETWORK_SECURITY_XML);
    }
    // Nothing debug-related leaked into flavor or release source sets.
    for (const other of ["intranet", "play", "release"]) {
      expect(fs.existsSync(path.join(platformProjectRoot, "app/src", other, "res/xml/network_security_config.xml"))).toBe(false);
    }
  });
});

// android/ is generated by expo prebuild and gitignored; when present locally, verify it matches the plugins.
const ANDROID_APP = path.resolve(__dirname, "../../android/app");
describe.skipIf(!requireGeneratedPathOrSkipLocally(ANDROID_APP, "generated android/ project"))("SEC-29 generated android/ project invariants", () => {
  const read = (rel: string) => fs.readFileSync(path.join(ANDROID_APP, rel), "utf8");

  it("main manifest bounds storage permissions and does not declare the battery-optimization permission", () => {
    const perms = usesPermissionsInXml(read("src/main/AndroidManifest.xml"));
    const readPerm = perms.find((p) => p.name === READ);
    const writePerm = perms.find((p) => p.name === WRITE);
    if (readPerm) {
      expect(readPerm.maxSdk).not.toBeNull();
      expect(Number(readPerm.maxSdk)).toBeLessThanOrEqual(32);
    }
    const mainXml = read("src/main/AndroidManifest.xml");
    for (const name of [READ, WRITE]) {
      const tag = mainXml.match(new RegExp('<uses-permission[^>]*android:name="' + name.replace(/\./g, "\\.") + '"[^>]*>'));
      if (tag) expect(tag[0]).toContain('tools:node="replace"');
    }
    if (writePerm) {
      expect(writePerm.maxSdk).not.toBeNull();
      expect(Number(writePerm.maxSdk)).toBeLessThanOrEqual(28);
    }
    expect(perms.map((p) => p.name)).not.toContain(BATTERY);
  });

  it("intranet flavor manifest declares the battery-optimization permission and matches the plugin output", () => {
    const xml = read("src/intranet/AndroidManifest.xml");
    expect(usesPermissionsInXml(xml).map((p) => p.name)).toContain(BATTERY);
    expect(xml).toBe(INTRANET_MANIFEST_XML);
  });

  it("play flavor (if it has its own manifest) does not declare the battery-optimization permission", () => {
    const playManifest = path.join(ANDROID_APP, "src/play/AndroidManifest.xml");
    if (fs.existsSync(playManifest)) {
      expect(fs.readFileSync(playManifest, "utf8")).not.toContain(BATTERY);
    }
  });

  it("main network security config is HTTPS-only and equals MAIN_NETWORK_SECURITY_XML", () => {
    const xml = read("src/main/res/xml/network_security_config.xml");
    expect(xml).toBe(MAIN_NETWORK_SECURITY_XML);
    expect(stripXmlComments(xml)).not.toMatch(/cleartextTrafficPermitted="true"/);
  });

  it("debug network security configs equal DEBUG_NETWORK_SECURITY_XML", () => {
    for (const sourceSet of DEBUG_SOURCE_SETS) {
      const file = path.join(ANDROID_APP, "src", sourceSet, "res/xml/network_security_config.xml");
      // debugOptimized only exists when the RN gradle plugin created that source set.
      if (sourceSet !== "debug" && !fs.existsSync(path.join(ANDROID_APP, "src", sourceSet))) continue;
      expect(fs.readFileSync(file, "utf8")).toBe(DEBUG_NETWORK_SECURITY_XML);
    }
  });

  it("no release/flavor source set ships a cleartext network security config", () => {
    for (const sourceSet of ["release", "intranet", "play", "intranetRelease", "playRelease"]) {
      const file = path.join(ANDROID_APP, "src", sourceSet, "res/xml/network_security_config.xml");
      if (fs.existsSync(file)) {
        expect(stripXmlComments(fs.readFileSync(file, "utf8"))).not.toMatch(/cleartextTrafficPermitted="true"/);
      }
    }
  });
});

