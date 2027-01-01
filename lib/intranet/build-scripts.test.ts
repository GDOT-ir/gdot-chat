import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  requireGeneratedPathOrSkipLocally,
  requireInputOrSkipLocally,
} from "@/lib/test/ci-env-guard";

import {
  SUPPORTED_UPDATE_ABIS,
  selectApkForAbis,
  verifySignedUpdateManifest,
} from "@/lib/updates/update-manifest";

const REPO_ROOT = path.resolve(__dirname, "../..");
const GEN_SCRIPT = path.join(REPO_ROOT, "tools/build/generate-release-keystore.sh");
const BUILD_SCRIPT = path.join(REPO_ROOT, "tools/build/build-release-apk.sh");
const INIT_UPDATE_KEY_SCRIPT = path.join(REPO_ROOT, "tools/updates/init-update-key.sh");
const SIGN_RELEASE_SCRIPT = path.join(REPO_ROOT, "tools/updates/sign-release.sh");

const tempDirs: string[] = [];

function makeExternalTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gdot-r5a-test-"));
  tempDirs.push(dir);
  return dir;
}

/**
 * Deterministic keytool shim (PERF-44): avoids spawning a JVM and running 4096-bit
 * RSA keygen three times under parallel load, while still verifying script flags,
 * file permissions, overwrite refusal, and SHA256 fingerprint parsing.
 */
function makeFakeKeytoolBin(dir: string): { binDir: string; logPath: string } {
  const binDir = path.join(dir, "fake-bin");
  const logPath = path.join(dir, "keytool-calls.log");
  fs.mkdirSync(binDir, { recursive: true });
  const shimPath = path.join(binDir, "keytool");
  const script = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    `echo "$*" >> "${logPath}"`,
    'MODE=""',
    'KS=""',
    'PREV=""',
    'for arg in "$@"; do',
    '  if [[ "$arg" == "-genkeypair" ]]; then MODE="gen"; fi',
    '  if [[ "$arg" == "-list" ]]; then MODE="list"; fi',
    '  if [[ "$PREV" == "-keystore" ]]; then KS="$arg"; fi',
    '  PREV="$arg"',
    "done",
    'if [[ "$MODE" == "gen" ]]; then',
    '  echo "FAKE-PKCS12-KEYSTORE" > "$KS"',
    "  exit 0",
    "fi",
    'if [[ "$MODE" == "list" ]]; then',
    '  echo "Certificate fingerprints:"',
    '  echo "  SHA256: AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD"',
    "  exit 0",
    "fi",
    "exit 0",
    "",
  ].join("\n");
  fs.writeFileSync(shimPath, script, { mode: 0o755 });
  return { binDir, logPath };
}

function pathWithShim(binDir: string): string {
  return `${binDir}${path.delimiter}${process.env.PATH ?? ""}`;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});


/** Minimal stored ZIP with one 16 KB-aligned arm64 library, so staging tests pass the 16 KB check. */
function alignedApkFixture(label: string): Buffer {
  const name = Buffer.from("lib/arm64-v8a/libfixture.so");
  const elf = Buffer.alloc(64 + 56);
  elf[0] = 0x7f; elf[1] = 0x45; elf[2] = 0x4c; elf[3] = 0x46;
  elf[4] = 2; elf[5] = 1; elf[6] = 1;
  elf.writeBigUInt64LE(64n, 32);
  elf.writeUInt16LE(64, 52);
  elf.writeUInt16LE(56, 54);
  elf.writeUInt16LE(1, 56);
  elf.writeUInt32LE(1, 64);
  elf.writeUInt32LE(5, 68);
  elf.writeBigUInt64LE(0x4000n, 64 + 48);
  const base = 30 + name.length;
  const pad = (16384 - (base % 16384)) % 16384;
  const extra = Buffer.alloc(pad < 4 && pad !== 0 ? pad + 16384 : pad);
  if (extra.length >= 4) {
    extra.writeUInt16LE(0xffff, 0);
    extra.writeUInt16LE(extra.length - 4, 2);
  }
  const comment = Buffer.from(label);
  const local = Buffer.alloc(30 + name.length + extra.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(elf.length, 18);
  local.writeUInt32LE(elf.length, 22);
  local.writeUInt16LE(name.length, 26);
  local.writeUInt16LE(extra.length, 28);
  name.copy(local, 30);
  extra.copy(local, 30 + name.length);
  const central = Buffer.alloc(46 + name.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(elf.length, 20);
  central.writeUInt32LE(elf.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt16LE(comment.length, 32);
  name.copy(central, 46);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length + comment.length, 12);
  eocd.writeUInt32LE(local.length + elf.length, 16);
  return Buffer.concat([local, elf, central, comment, eocd]);
}

// These scripts need the generated android/ project (android/gradlew) and the pinned libsignal
// artifacts (modules/gdot-libsignal/android/vendor-m2 or the Gradle cache). Locally a missing
// input skips this suite; on CI it fails with a clear message.
function libsignalArtifactsPresent(): boolean {
  try {
    execFileSync("bash", [path.join(REPO_ROOT, "tools/build/verify-libsignal-hashes.sh")], { stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}
const hasGeneratedAndroid = requireGeneratedPathOrSkipLocally(
  path.join(REPO_ROOT, "android/gradlew"),
  "generated android/ project (android/gradlew)",
);
const hasLibsignalArtifacts = requireInputOrSkipLocally(
  libsignalArtifactsPresent(),
  "pinned libsignal 0.109.3 artifacts",
  {
    detail:
      "tools/build/verify-libsignal-hashes.sh could not find them in modules/gdot-libsignal/android/vendor-m2 or the Gradle cache.",
  },
);
const releaseScriptsReady = hasGeneratedAndroid && hasLibsignalArtifacts;

describe.skipIf(!releaseScriptsReady)("tools/build/ release scripts", () => {
  it("passes bash -n syntax checks for build-release-apk.sh and sign-release.sh", () => {
    expect(() =>
      execFileSync("bash", ["-n", BUILD_SCRIPT, SIGN_RELEASE_SCRIPT], { stdio: "pipe" }),
    ).not.toThrow();
  });

  it("generate-release-keystore.sh refuses to write inside the git repository", () => {
    const insidePath = path.join(REPO_ROOT, "should-not-exist-test.keystore");
    let failed = false;
    let stderr = "";
    try {
      execFileSync("bash", [GEN_SCRIPT, insidePath], {
        env: {
          ...process.env,
          GDOT_RELEASE_STORE_PASSWORD: "test-password-123456",
          GDOT_RELEASE_KEY_PASSWORD: "test-password-123456",
        },
        stdio: "pipe",
      });
    } catch (err: unknown) {
      failed = true;
      stderr = String((err as { stderr?: Buffer }).stderr ?? "");
    }
    expect(failed).toBe(true);
    expect(stderr).toContain("inside a git repository");
    expect(fs.existsSync(insidePath)).toBe(false);
  });

  it("generate-release-keystore.sh creates a PKCS12 keystore outside the repo, prints SHA256, and refuses overwrite", () => {
    const dir = makeExternalTempDir();
    const ksPath = path.join(dir, "gdot-test-release.keystore");
    const { binDir, logPath } = makeFakeKeytoolBin(dir);
    const env = {
      ...process.env,
      PATH: pathWithShim(binDir),
      GDOT_RELEASE_STORE_PASSWORD: "test-store-pass-9876",
      GDOT_RELEASE_KEY_PASSWORD: "test-key-pass-9876",
    };

    const stdout = execFileSync("bash", [GEN_SCRIPT, ksPath, "--alias", "gdot-test"], {
      env,
      encoding: "utf8",
      stdio: "pipe",
    });

    expect(fs.existsSync(ksPath)).toBe(true);
    expect(stdout).toContain("Release keystore generated successfully.");
    expect(fs.statSync(ksPath).mode & 0o777).toBe(0o600);
    expect(stdout).toMatch(/SHA256:\s+[0-9A-F:]{20,}/);
    const callLog = fs.readFileSync(logPath, "utf8");
    expect(callLog).toContain("-storetype PKCS12");
    expect(callLog).toContain("-keyalg RSA");
    expect(callLog).toContain("-keysize 4096");
    expect(callLog).toContain("-sigalg SHA256withRSA");
    expect(callLog).toContain("-alias gdot-test");

    // Refuses to overwrite existing keystore.
    let overwriteFailed = false;
    try {
      execFileSync("bash", [GEN_SCRIPT, ksPath, "--alias", "gdot-test"], { env, stdio: "pipe" });
    } catch {
      overwriteFailed = true;
    }
    expect(overwriteFailed).toBe(true);
  });

  it("build-release-apk.sh --check-only fails closed on missing config and succeeds with valid external keystore", () => {
    // 1) Fails closed when signing env vars are missing (pointing props file to nonexistent path).
    let missingFailed = false;
    let missingStderr = "";
    try {
      execFileSync("bash", [BUILD_SCRIPT, "--check-only"], {
        env: {
          NODE_ENV: process.env.NODE_ENV,
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          GDOT_RELEASE_SIGNING_PROPERTIES: "/tmp/nonexistent-gdot-signing-props-test.properties",
        },
        stdio: "pipe",
      });
    } catch (err: unknown) {
      missingFailed = true;
      missingStderr = String((err as { stderr?: Buffer }).stderr ?? "");
    }
    expect(missingFailed).toBe(true);
    expect(missingStderr).toContain("Missing required release signing configuration");

    // 2) Generate a real keystore in an external temp dir and verify --check-only passes.
    const dir = makeExternalTempDir();
    const ksPath = path.join(dir, "gdot-check.keystore");
    const { binDir } = makeFakeKeytoolBin(dir);
    execFileSync("bash", [GEN_SCRIPT, ksPath, "--alias", "gdot-check"], {
      env: {
        ...process.env,
        PATH: pathWithShim(binDir),
        GDOT_RELEASE_STORE_PASSWORD: "check-pass-123456",
        GDOT_RELEASE_KEY_PASSWORD: "check-pass-123456",
      },
      stdio: "pipe",
    });

    const okOut = execFileSync("bash", [BUILD_SCRIPT, "--check-only", "--offline"], {
      env: {
        NODE_ENV: process.env.NODE_ENV,
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        GDOT_RELEASE_SIGNING_PROPERTIES: "/tmp/nonexistent-gdot-signing-props-test.properties",
        GDOT_RELEASE_STORE_FILE: ksPath,
        GDOT_RELEASE_KEY_ALIAS: "gdot-check",
        GDOT_RELEASE_STORE_PASSWORD: "check-pass-123456",
        GDOT_RELEASE_KEY_PASSWORD: "check-pass-123456",
      },
      encoding: "utf8",
      stdio: "pipe",
    });
    expect(okOut).toContain("Release build signing configuration verified.");
    expect(okOut).toContain("Offline:  yes");
    expect(okOut).toContain("ABIs:     arm64-v8a armeabi-v7a x86_64 x86 universal");
  });

  it("build-release-apk.sh collects and stages all 5 split APKs + legacy universal APK for UpdatesController and chains into sign-release.sh", () => {
    const dir = makeExternalTempDir();
    const ksPath = path.join(dir, "gdot-stage.keystore");
    const fakeGradleDir = path.join(dir, "gradle-outputs");
    const stagedDir = path.join(dir, "updates-staged");
    const emptySdkDir = path.join(dir, "empty-sdk");
    fs.mkdirSync(fakeGradleDir, { recursive: true });
    fs.mkdirSync(emptySdkDir, { recursive: true });

    const { binDir } = makeFakeKeytoolBin(dir);
    execFileSync("bash", [GEN_SCRIPT, ksPath, "--alias", "gdot-stage"], {
      env: {
        ...process.env,
        PATH: pathWithShim(binDir),
        GDOT_RELEASE_STORE_PASSWORD: "stage-pass-123456",
        GDOT_RELEASE_KEY_PASSWORD: "stage-pass-123456",
      },
      stdio: "pipe",
    });

    const buildEnv = {
      NODE_ENV: process.env.NODE_ENV,
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      ANDROID_HOME: emptySdkDir,
      ANDROID_SDK_ROOT: emptySdkDir,
      GDOT_RELEASE_SIGNING_PROPERTIES: "/tmp/nonexistent-gdot-signing-props-test.properties",
      GDOT_RELEASE_STORE_FILE: ksPath,
      GDOT_RELEASE_KEY_ALIAS: "gdot-stage",
      GDOT_RELEASE_STORE_PASSWORD: "stage-pass-123456",
      GDOT_RELEASE_KEY_PASSWORD: "stage-pass-123456",
    };

    // 1) Fails closed when any split APK is missing.
    fs.writeFileSync(
      path.join(fakeGradleDir, "app-intranet-arm64-v8a-release.apk"),
      Buffer.from("PK\x03\x04only-arm64"),
    );
    let missingSplitFailed = false;
    try {
      execFileSync(
        "bash",
        [BUILD_SCRIPT, "--from-apk-dir", fakeGradleDir, "--out-dir", stagedDir, "--version-code", "42"],
        { env: buildEnv, stdio: "pipe" },
      );
    } catch {
      missingSplitFailed = true;
    }
    expect(missingSplitFailed).toBe(true);

    // 2) Populate all 5 expected Gradle split APKs and run staging.
    for (const abi of SUPPORTED_UPDATE_ABIS) {
      fs.writeFileSync(
        path.join(fakeGradleDir, `app-intranet-${abi}-release.apk`),
        alignedApkFixture(`built-${abi}-v42`),
      );
    }

    const stageOut = execFileSync(
      "bash",
      [BUILD_SCRIPT, "--from-apk-dir", fakeGradleDir, "--out-dir", stagedDir, "--version-code", "42"],
      { env: buildEnv, encoding: "utf8", stdio: "pipe" },
    );
    expect(stageOut).toContain("Signed release APKs ready (5 artifacts):");
    expect(stageOut).toContain("Staged release APKs for UpdatesController");

    for (const abi of SUPPORTED_UPDATE_ABIS) {
      const stagedPath = path.join(stagedDir, `gdot-chat-42-${abi}.apk`);
      expect(fs.existsSync(stagedPath)).toBe(true);
      expect(fs.readFileSync(stagedPath)).toEqual(alignedApkFixture(`built-${abi}-v42`));
    }
    // Legacy universal filename matches universal split byte-for-byte.
    const legacyPath = path.join(stagedDir, "gdot-chat-42.apk");
    expect(fs.existsSync(legacyPath)).toBe(true);
    expect(fs.readFileSync(legacyPath)).toEqual(
      fs.readFileSync(path.join(stagedDir, "gdot-chat-42-universal.apk")),
    );

    // 3) Chain directly into sign-release.sh --apk-dir and verify client manifest + ABI selection.
    const updateKeyPath = path.join(dir, "update-sign.key");
    const manifestPath = path.join(stagedDir, "manifest.json");
    execFileSync("bash", [INIT_UPDATE_KEY_SCRIPT, updateKeyPath], { stdio: "pipe" });
    const pubB64 = fs.readFileSync(`${updateKeyPath}.pub`, "utf8").trim();

    execFileSync(
      "bash",
      [
        SIGN_RELEASE_SCRIPT,
        "--apk-dir",
        stagedDir,
        "--version-name",
        "0.42.0",
        "--version-code",
        "42",
        "--key",
        updateKeyPath,
        "--out",
        manifestPath,
      ],
      { stdio: "pipe" },
    );

    const verified = verifySignedUpdateManifest(
      JSON.parse(fs.readFileSync(manifestPath, "utf8")),
      pubB64,
      1,
      "stable",
    );
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(selectApkForAbis(verified.manifest, ["arm64-v8a"]).apkPath).toBe(
        "/v1/updates/apk/42/arm64-v8a",
      );
      expect(selectApkForAbis(verified.manifest, ["x86"]).apkPath).toBe(
        "/v1/updates/apk/42/x86",
      );
      expect(selectApkForAbis(verified.manifest, []).apkPath).toBe(
        "/v1/updates/apk/42/universal",
      );
    }
  });
});
