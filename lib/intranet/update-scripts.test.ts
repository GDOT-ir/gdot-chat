import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  SUPPORTED_UPDATE_ABIS,
  canonicalizeUpdateStatement,
  selectApkForAbis,
  verifySignedUpdateManifest,
  type UpdateAbi,
} from "@/lib/updates/update-manifest";

const REPO_ROOT = path.resolve(__dirname, "../..");
const INIT_SCRIPT = path.join(REPO_ROOT, "tools/updates/init-update-key.sh");
const SIGN_SCRIPT = path.join(REPO_ROOT, "tools/updates/sign-release.sh");

function sha256Hex(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

describe("tools/updates offline Ed25519 signing scripts", () => {
  it("refuses to write signing key inside the git repository", () => {
    const insideRepoPath = path.join(REPO_ROOT, "should-not-exist-update.key");
    expect(() =>
      execFileSync("bash", [INIT_SCRIPT, insideRepoPath], { encoding: "utf8", stdio: "pipe" }),
    ).toThrow();
    expect(fs.existsSync(insideRepoPath)).toBe(false);
  });

  it("generates an external Ed25519 keypair, signs a single legacy APK, and passes client manifest verification", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gdot-update-script-test-"));
    try {
      const keyPath = path.join(tmpDir, "update.key");
      const pubPath = `${keyPath}.pub`;
      const apkPath = path.join(tmpDir, "gdot-chat-7.apk");
      const manifestPath = path.join(tmpDir, "manifest.json");

      execFileSync("bash", [INIT_SCRIPT, keyPath], { encoding: "utf8", stdio: "pipe" });
      expect(fs.existsSync(keyPath)).toBe(true);
      expect(fs.existsSync(pubPath)).toBe(true);

      const pubB64 = fs.readFileSync(pubPath, "utf8").trim();
      const apkBytes = Buffer.from("PK\x03\x04dummy-release-apk-v7");
      fs.writeFileSync(apkPath, apkBytes);

      execFileSync(
        "bash",
        [
          SIGN_SCRIPT,
          "--apk",
          apkPath,
          "--version-name",
          "0.7.0",
          "--version-code",
          "7",
          "--key",
          keyPath,
          "--notes",
          "Offline intranet test release",
          "--out",
          manifestPath,
        ],
        { encoding: "utf8", stdio: "pipe" },
      );

      const envelope = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
        statement: string;
        signature: string;
      };
      const verified = verifySignedUpdateManifest(envelope, pubB64, 3, "stable");
      expect(verified.ok).toBe(true);
      if (verified.ok) {
        expect(verified.isNewer).toBe(true);
        expect(verified.manifest.versionCode).toBe(7);
        expect(verified.manifest.versionName).toBe("0.7.0");
        expect(verified.manifest.releaseNotes).toBe("Offline intranet test release");
        expect(verified.manifest.apkSha256).toBe(sha256Hex(apkBytes));
        expect(verified.manifest.apkSizeBytes).toBe(apkBytes.length);
        expect(verified.manifest.apkPath).toBe("/v1/updates/apk/7");
        expect(verified.manifest.apksByAbi).toBeUndefined();

        const selected = selectApkForAbis(verified.manifest, ["arm64-v8a", "armeabi-v7a"]);
        expect(selected.abi).toBe("universal");
        expect(selected.apkPath).toBe("/v1/updates/apk/7");
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("signs all 4 per-ABI splits + universal via --apk-dir (UpdatesController filenames) with canonical JSON", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gdot-update-abi-dir-test-"));
    try {
      const keyPath = path.join(tmpDir, "update.key");
      const pubPath = `${keyPath}.pub`;
      const apkDir = path.join(tmpDir, "updates");
      const manifestPath = path.join(apkDir, "manifest.json");
      fs.mkdirSync(apkDir, { recursive: true });

      execFileSync("bash", [INIT_SCRIPT, keyPath], { encoding: "utf8", stdio: "pipe" });
      const pubB64 = fs.readFileSync(pubPath, "utf8").trim();

      const payloads: Record<UpdateAbi, Buffer> = {
        "arm64-v8a": Buffer.from("PK\x03\x04arm64-v8a-split-v12"),
        "armeabi-v7a": Buffer.from("PK\x03\x04armeabi-v7a-split-v12-longer"),
        x86_64: Buffer.from("PK\x03\x04x86_64-split-v12-extra"),
        x86: Buffer.from("PK\x03\x04x86-split-v12"),
        universal: Buffer.from("PK\x03\x04universal-fallback-v12-all-abis"),
      };

      for (const abi of SUPPORTED_UPDATE_ABIS) {
        fs.writeFileSync(path.join(apkDir, `gdot-chat-12-${abi}.apk`), payloads[abi]);
      }
      fs.writeFileSync(path.join(apkDir, "gdot-chat-12.apk"), payloads.universal);

      execFileSync(
        "bash",
        [
          SIGN_SCRIPT,
          "--apk-dir",
          apkDir,
          "--version-name",
          "0.12.0",
          "--version-code",
          "12",
          "--min-supported",
          "5",
          "--key",
          keyPath,
          "--notes",
          "PERF-08 multi-ABI split release",
          "--out",
          manifestPath,
        ],
        { encoding: "utf8", stdio: "pipe" },
      );

      const envelope = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
        statement: string;
        signature: string;
      };
      // Verify canonical JSON ordering matches canonicalizeUpdateStatement().
      const parsedStmt = JSON.parse(envelope.statement) as Record<string, unknown>;
      expect(envelope.statement).toBe(canonicalizeUpdateStatement(parsedStmt));

      const verified = verifySignedUpdateManifest(envelope, pubB64, 10, "stable");
      expect(verified.ok).toBe(true);
      if (verified.ok) {
        expect(verified.isNewer).toBe(true);
        expect(verified.manifest.versionCode).toBe(12);
        expect(verified.manifest.minSupportedVersionCode).toBe(5);
        // Top-level fields match universal fallback for older app versions.
        expect(verified.manifest.apkPath).toBe("/v1/updates/apk/12");
        expect(verified.manifest.apkSha256).toBe(sha256Hex(payloads.universal));
        expect(verified.manifest.apkSizeBytes).toBe(payloads.universal.length);

        // All 5 ABIs exist in apksByAbi with exact SHA-256, byte size, and URL.
        for (const abi of SUPPORTED_UPDATE_ABIS) {
          const desc = verified.manifest.apksByAbi?.[abi];
          expect(desc).toBeDefined();
          expect(desc?.apkPath).toBe(`/v1/updates/apk/12/${abi}`);
          expect(desc?.apkSha256).toBe(sha256Hex(payloads[abi]));
          expect(desc?.apkSizeBytes).toBe(payloads[abi].length);
        }

        // selectApkForAbis picks each split ABI and falls back to universal.
        for (const abi of ["arm64-v8a", "armeabi-v7a", "x86_64", "x86"] as const) {
          const chosen = selectApkForAbis(verified.manifest, [abi]);
          expect(chosen.abi).toBe(abi);
          expect(chosen.apkPath).toBe(`/v1/updates/apk/12/${abi}`);
          expect(chosen.apkSha256).toBe(sha256Hex(payloads[abi]));
        }
        const fallback = selectApkForAbis(verified.manifest, ["riscv64"]);
        expect(fallback.abi).toBe("universal");
        expect(fallback.apkPath).toBe("/v1/updates/apk/12/universal");
        expect(fallback.apkSha256).toBe(sha256Hex(payloads.universal));

        const emptyFallback = selectApkForAbis(verified.manifest, []);
        expect(emptyFallback.abi).toBe("universal");
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("discovers direct Gradle output filenames (app-intranet-<abi>-release.apk) via --apk-dir", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gdot-update-gradle-dir-test-"));
    try {
      const keyPath = path.join(tmpDir, "update.key");
      const pubPath = `${keyPath}.pub`;
      const gradleDir = path.join(tmpDir, "release");
      fs.mkdirSync(gradleDir, { recursive: true });

      execFileSync("bash", [INIT_SCRIPT, keyPath], { encoding: "utf8", stdio: "pipe" });
      const pubB64 = fs.readFileSync(pubPath, "utf8").trim();

      for (const abi of SUPPORTED_UPDATE_ABIS) {
        fs.writeFileSync(
          path.join(gradleDir, `app-intranet-${abi}-release.apk`),
          Buffer.from(`PK\x03\x04gradle-${abi}-v15`),
        );
      }

      const rawStdout = execFileSync(
        "bash",
        [
          SIGN_SCRIPT,
          "--apk-dir",
          gradleDir,
          "--version-name",
          "0.15.0",
          "--version-code",
          "15",
          "--key",
          keyPath,
        ],
        { encoding: "utf8", stdio: "pipe" },
      );

      const verified = verifySignedUpdateManifest(JSON.parse(rawStdout), pubB64, 1, "stable");
      expect(verified.ok).toBe(true);
      if (verified.ok) {
        expect(Object.keys(verified.manifest.apksByAbi ?? {}).sort()).toEqual(
          [...SUPPORTED_UPDATE_ABIS].sort(),
        );
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports explicit --abi-apk flags and fails closed on unknown ABIs or missing universal fallback", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gdot-update-abi-explicit-test-"));
    try {
      const keyPath = path.join(tmpDir, "update.key");
      const pubPath = `${keyPath}.pub`;
      execFileSync("bash", [INIT_SCRIPT, keyPath], { encoding: "utf8", stdio: "pipe" });
      const pubB64 = fs.readFileSync(pubPath, "utf8").trim();

      const arm64Apk = path.join(tmpDir, "arm64.apk");
      const univApk = path.join(tmpDir, "universal.apk");
      fs.writeFileSync(arm64Apk, Buffer.from("PK\x03\x04explicit-arm64"));
      fs.writeFileSync(univApk, Buffer.from("PK\x03\x04explicit-universal"));

      // 1) --apk + --abi-apk succeeds and includes both arm64-v8a and universal in apksByAbi.
      const out = execFileSync(
        "bash",
        [
          SIGN_SCRIPT,
          "--apk",
          univApk,
          "--abi-apk",
          `arm64-v8a=${arm64Apk}`,
          "--version-name",
          "0.20.0",
          "--version-code",
          "20",
          "--key",
          keyPath,
        ],
        { encoding: "utf8", stdio: "pipe" },
      );
      const verified = verifySignedUpdateManifest(JSON.parse(out), pubB64, 1, "stable");
      expect(verified.ok).toBe(true);
      if (verified.ok) {
        expect(verified.manifest.apksByAbi?.["arm64-v8a"]?.apkPath).toBe("/v1/updates/apk/20/arm64-v8a");
        expect(verified.manifest.apksByAbi?.universal?.apkPath).toBe("/v1/updates/apk/20/universal");
      }

      // 2) Rejects unknown ABI.
      expect(() =>
        execFileSync(
          "bash",
          [
            SIGN_SCRIPT,
            "--apk",
            univApk,
            "--abi-apk",
            `mips64=${arm64Apk}`,
            "--version-name",
            "0.20.0",
            "--version-code",
            "20",
            "--key",
            keyPath,
          ],
          { encoding: "utf8", stdio: "pipe" },
        ),
      ).toThrow();

      // 3) Rejects --abi-apk without universal fallback.
      expect(() =>
        execFileSync(
          "bash",
          [
            SIGN_SCRIPT,
            "--abi-apk",
            `arm64-v8a=${arm64Apk}`,
            "--version-name",
            "0.20.0",
            "--version-code",
            "20",
            "--key",
            keyPath,
          ],
          { encoding: "utf8", stdio: "pipe" },
        ),
      ).toThrow();

      // 4) Rejects --apk-dir when any of the 5 ABIs is missing.
      const incompleteDir = path.join(tmpDir, "incomplete");
      fs.mkdirSync(incompleteDir, { recursive: true });
      fs.writeFileSync(path.join(incompleteDir, "app-intranet-arm64-v8a-release.apk"), Buffer.from("PK\x03\x04only-one"));
      expect(() =>
        execFileSync(
          "bash",
          [
            SIGN_SCRIPT,
            "--apk-dir",
            incompleteDir,
            "--version-name",
            "0.20.0",
            "--version-code",
            "20",
            "--key",
            keyPath,
          ],
          { encoding: "utf8", stdio: "pipe" },
        ),
      ).toThrow();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
