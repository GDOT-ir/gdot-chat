#!/usr/bin/env node
/**
 * PERF-08: Automated Android ABI compatibility verification script.
 *
 * Verifies that every target release ABI (default: arm64-v8a, armeabi-v7a, x86_64, x86)
 * is supported across:
 *   1. plugins/with-gdot-release-hardening.js (splits.abi + universalApk)
 *   2. android/gradle.properties (reactNativeArchitectures, when android/ exists)
 *   3. Native AAR/JAR dependencies (vendored under modules/ & android/, and Gradle-cached libsignal-android AAR)
 *   4. Native jniLibs/ directories under modules/ and android/ (excluding build/)
 *   5. Bundled node_modules native .so directories (expo-sqlite vec/ and libsql/)
 *
 * Zero external npm dependencies; parses ZIP Central Directory directly in Node.
 * Usage:
 *   node scripts/check-android-abis.mjs [--abis=arm64-v8a,armeabi-v7a,x86_64,x86] [--root=/path/to/repo] [--gradle-cache=/path/to/caches]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const KNOWN_ABIS = new Set(["arm64-v8a", "armeabi-v7a", "x86_64", "x86"]);
const DEFAULT_ABIS = ["arm64-v8a", "armeabi-v7a", "x86_64", "x86"];

/**
 * Pure Node ZIP entry filename lister (reads Central Directory headers, no external unzip needed).
 * Supports standard ZIP files (AAR/JAR).
 */
export function listZipEntries(zipPath) {
  const buf = fs.readFileSync(zipPath);
  const minEocdSize = 22;
  if (buf.length < minEocdSize) {
    throw new Error("File too small to be a ZIP archive: " + zipPath);
  }

  // Locate End of Central Directory record (signature 0x06054b50), scanning backwards up to 64 KiB + 22 bytes.
  const maxSearch = Math.min(buf.length, 65535 + minEocdSize);
  let eocdOffset = -1;
  for (let i = buf.length - minEocdSize; i >= buf.length - maxSearch; i--) {
    if (
      buf[i] === 0x50 &&
      buf[i + 1] === 0x4b &&
      buf[i + 2] === 0x05 &&
      buf[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error("ZIP EOCD record not found in " + zipPath);
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  const entries = [];
  let offset = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (offset + 46 > buf.length) break;
    const sig = buf.readUInt32LE(offset);
    if (sig !== 0x02014b50) {
      throw new Error("Invalid ZIP Central Directory signature at offset " + offset + " in " + zipPath);
    }
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString("utf8");
    entries.push(name);
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/**
 * Extract ABIs that contain at least one native .so library inside a ZIP (AAR/JAR).
 */
export function extractAbisFromArchive(archivePath) {
  const entries = listZipEntries(archivePath);
  const abis = new Set();
  for (const entry of entries) {
    const match = entry.match(/^(?:jni|lib)\/([^/]+)\/[^/]+\.so$/);
    if (match && KNOWN_ABIS.has(match[1])) {
      abis.add(match[1]);
    }
  }
  return Array.from(abis).sort();
}

function walkFiles(dir, predicate, results = []) {
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "build" || entry.name === ".gradle" || entry.name === "node_modules" || entry.name === ".git") {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, predicate, results);
    } else if (predicate(full, entry.name)) {
      results.push(full);
    }
  }
  return results;
}

function walkDirs(dir, targetName, results = []) {
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "build" || entry.name === ".gradle" || entry.name === "node_modules" || entry.name === ".git") {
      continue;
    }
    if (!entry.isDirectory()) continue;
    const full = path.join(dir, entry.name);
    if (entry.name === targetName) {
      results.push(full);
    } else {
      walkDirs(full, targetName, results);
    }
  }
  return results;
}

function listAbisInDirectory(dir) {
  if (!fs.existsSync(dir)) return [];
  const abis = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !KNOWN_ABIS.has(entry.name)) continue;
    const abiDir = path.join(dir, entry.name);
    const hasSo = fs.readdirSync(abiDir).some((f) => f.endsWith(".so"));
    if (hasSo) abis.push(entry.name);
  }
  return abis.sort();
}

function findGradleCachedLibsignalAar(gradleCacheDir, preferredVersion) {
  const base = path.join(gradleCacheDir, "modules-2", "files-2.1", "org.signal", "libsignal-android");
  if (!fs.existsSync(base)) return null;

  const versions = fs
    .readdirSync(base, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

  const ordered = preferredVersion && versions.includes(preferredVersion)
    ? [preferredVersion, ...versions.filter((v) => v !== preferredVersion)]
    : versions.sort().reverse();

  for (const ver of ordered) {
    const verDir = path.join(base, ver);
    for (const hashDir of fs.readdirSync(verDir, { withFileTypes: true })) {
      if (!hashDir.isDirectory()) continue;
      const candidateDir = path.join(verDir, hashDir.name);
      const aar = fs.readdirSync(candidateDir).find((f) => f.endsWith(".aar"));
      if (aar) return path.join(candidateDir, aar);
    }
  }
  return null;
}

function detectPinnedLibsignalVersion(repoRoot) {
  const gradlePath = path.join(repoRoot, "modules/gdot-libsignal/android/build.gradle");
  if (!fs.existsSync(gradlePath)) return null;
  const src = fs.readFileSync(gradlePath, "utf8");
  const m = src.match(/org\.signal:libsignal-android:([0-9.]+)/);
  return m ? m[1] : null;
}

export async function runAndroidAbiCheck({
  repoRoot,
  targetAbis,
  gradleCacheDir = path.join(os.homedir(), ".gradle", "caches"),
} = {}) {
  const root = path.resolve(repoRoot ?? process.cwd());
  const pluginPath = path.join(root, "plugins/with-gdot-release-hardening.js");

  let pluginMod = null;
  if (fs.existsSync(pluginPath)) {
    pluginMod = await import(pathToFileURL(pluginPath).href);
  }

  const effectiveTargetAbis =
    targetAbis && targetAbis.length > 0
      ? targetAbis
      : Array.isArray(pluginMod?.TARGET_RELEASE_ABIS) && pluginMod.TARGET_RELEASE_ABIS.length > 0
        ? pluginMod.TARGET_RELEASE_ABIS
        : DEFAULT_ABIS;

  const checks = [];

  // 1. Release hardening plugin
  if (pluginMod) {
    const pluginAbis = Array.isArray(pluginMod.TARGET_RELEASE_ABIS) ? [...pluginMod.TARGET_RELEASE_ABIS] : [];
    const block = String(pluginMod.ABI_BLOCK ?? "");
    const hasUniversal = /universalApk\s+true/.test(block);
    const missing = effectiveTargetAbis.filter((abi) => !pluginAbis.includes(abi) || !block.includes(abi));
    const ok = missing.length === 0 && hasUniversal;
    checks.push({
      name: "plugins/with-gdot-release-hardening.js",
      foundAbis: pluginAbis,
      missingAbis: missing,
      ok,
      note: hasUniversal ? "universalApk=true" : "MISSING universalApk=true",
    });
  } else {
    checks.push({
      name: "plugins/with-gdot-release-hardening.js",
      foundAbis: [],
      missingAbis: [...effectiveTargetAbis],
      ok: false,
      note: "plugin file not found",
    });
  }

  // 2. android/gradle.properties (if generated android/ exists)
  const gradlePropsPath = path.join(root, "android/gradle.properties");
  if (fs.existsSync(gradlePropsPath)) {
    const props = fs.readFileSync(gradlePropsPath, "utf8");
    const m = props.match(/^reactNativeArchitectures=(.+)$/m);
    const foundAbis = m
      ? m[1]
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    const missing = effectiveTargetAbis.filter((abi) => !foundAbis.includes(abi));
    checks.push({
      name: "android/gradle.properties (reactNativeArchitectures)",
      foundAbis,
      missingAbis: missing,
      ok: missing.length === 0,
      note: m ? "" : "reactNativeArchitectures property missing",
    });
  }

  // 3. Vendored .aar files under modules/ and android/
  const vendoredArchives = [
    ...walkFiles(path.join(root, "modules"), (_full, name) => name.endsWith(".aar")),
    ...walkFiles(path.join(root, "android"), (_full, name) => name.endsWith(".aar")),
  ];

  let checkedLibsignalAar = false;
  for (const archivePath of vendoredArchives) {
    const abis = extractAbisFromArchive(archivePath);
    if (abis.length === 0) continue; // pure Java/Kotlin AAR with no native .so libraries
    if (path.basename(archivePath).includes("libsignal")) checkedLibsignalAar = true;
    const missing = effectiveTargetAbis.filter((abi) => !abis.includes(abi));
    checks.push({
      name: path.relative(root, archivePath),
      foundAbis: abis,
      missingAbis: missing,
      ok: missing.length === 0,
      note: "vendored AAR",
    });
  }

  // Check Gradle-cached libsignal-android AAR when not vendored inside repo
  if (!checkedLibsignalAar) {
    const pinnedVer = detectPinnedLibsignalVersion(root);
    const cachedAar = findGradleCachedLibsignalAar(gradleCacheDir, pinnedVer);
    if (cachedAar) {
      const abis = extractAbisFromArchive(cachedAar);
      const missing = effectiveTargetAbis.filter((abi) => !abis.includes(abi));
      checks.push({
        name: path.basename(cachedAar) + " (Gradle cache)",
        foundAbis: abis,
        missingAbis: missing,
        ok: missing.length === 0,
        note: "libsignal_jni.so",
      });
    }
  }

  // 4. Native jniLibs directories under modules/ and android/
  const jniLibsDirs = [
    ...walkDirs(path.join(root, "modules"), "jniLibs"),
    ...walkDirs(path.join(root, "android"), "jniLibs"),
  ];
  for (const dir of jniLibsDirs) {
    const abis = listAbisInDirectory(dir);
    if (abis.length === 0) continue;
    const missing = effectiveTargetAbis.filter((abi) => !abis.includes(abi));
    checks.push({
      name: path.relative(root, dir),
      foundAbis: abis,
      missingAbis: missing,
      ok: missing.length === 0,
      note: "jniLibs",
    });
  }

  // 5. Bundled prebuilt native .so directories in node_modules (expo-sqlite)
  const nodePrebuiltDirs = [
    "node_modules/expo-sqlite/android/vec",
    "node_modules/expo-sqlite/android/libsql",
  ];
  for (const rel of nodePrebuiltDirs) {
    const full = path.join(root, rel);
    if (!fs.existsSync(full)) continue;
    const abis = listAbisInDirectory(full);
    if (abis.length === 0) continue;
    const missing = effectiveTargetAbis.filter((abi) => !abis.includes(abi));
    checks.push({
      name: rel,
      foundAbis: abis,
      missingAbis: missing,
      ok: missing.length === 0,
      note: "prebuilt .so",
    });
  }

  const ok = checks.every((c) => c.ok);
  return { ok, targetAbis: effectiveTargetAbis, checks };
}

function parseCliArgs(argv) {
  let abis = null;
  let repoRoot = process.cwd();
  let gradleCacheDir = path.join(os.homedir(), ".gradle", "caches");

  for (const arg of argv) {
    if (arg.startsWith("--abis=")) {
      abis = arg
        .slice("--abis=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg.startsWith("--root=")) {
      repoRoot = arg.slice("--root=".length);
    } else if (arg.startsWith("--gradle-cache=")) {
      gradleCacheDir = arg.slice("--gradle-cache=".length);
    }
  }
  return { abis, repoRoot, gradleCacheDir };
}

function formatTable(result) {
  const lines = [];
  lines.push("Android ABI Compatibility Check (target: " + result.targetAbis.join(", ") + ")");
  lines.push("-".repeat(96));
  const nameWidth = Math.max(44, ...result.checks.map((c) => c.name.length + 2));
  lines.push("Dependency".padEnd(nameWidth) + "Status".padEnd(10) + "Supported ABIs");
  lines.push("-".repeat(96));
  for (const c of result.checks) {
    const status = c.ok ? "PASS" : "FAIL";
    const abisStr = c.foundAbis.length > 0 ? c.foundAbis.join(", ") : "(none)";
    const detail = c.missingAbis.length > 0
      ? " [missing: " + c.missingAbis.join(", ") + "]"
      : c.note
        ? " (" + c.note + ")"
        : "";
    lines.push(c.name.padEnd(nameWidth) + status.padEnd(10) + abisStr + detail);
  }
  lines.push("-".repeat(96));
  return lines.join("\n");
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const { abis, repoRoot, gradleCacheDir } = parseCliArgs(process.argv.slice(2));
  runAndroidAbiCheck({ repoRoot, targetAbis: abis, gradleCacheDir })
    .then((result) => {
      console.log(formatTable(result));
      if (!result.ok) {
        const failed = result.checks.filter((c) => !c.ok);
        console.error(
          "\nERROR: " + failed.length + " dependency check(s) failed ABI compatibility for [" + result.targetAbis.join(", ") + "].\n" +
            "Fix the missing ABI(s) or update TARGET_RELEASE_ABIS in plugins/with-gdot-release-hardening.js.",
        );
        process.exit(1);
      }
      console.log("OK: All " + result.checks.length + " checked dependencies support [" + result.targetAbis.join(", ") + "].");
    })
    .catch((err) => {
      console.error("ERROR running Android ABI check:", err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}

