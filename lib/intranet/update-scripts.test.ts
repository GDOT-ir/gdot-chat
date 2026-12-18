import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { verifySignedUpdateManifest } from "@/lib/updates/update-manifest";

const REPO_ROOT = path.resolve(__dirname, "../..");
const INIT_SCRIPT = path.join(REPO_ROOT, "tools/updates/init-update-key.sh");
const SIGN_SCRIPT = path.join(REPO_ROOT, "tools/updates/sign-release.sh");

describe("tools/updates offline Ed25519 signing scripts", () => {
  it("refuses to write signing key inside the git repository", () => {
    const insideRepoPath = path.join(REPO_ROOT, "should-not-exist-update.key");
    expect(() =>
      execFileSync("bash", [INIT_SCRIPT, insideRepoPath], { encoding: "utf8", stdio: "pipe" }),
    ).toThrow();
    expect(fs.existsSync(insideRepoPath)).toBe(false);
  });

  it("generates an external Ed25519 keypair, signs an APK, and passes client manifest verification", () => {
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
      fs.writeFileSync(apkPath, Buffer.from("PK\x03\x04dummy-release-apk-v7"));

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

      const envelope = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as unknown;
      const verified = verifySignedUpdateManifest(envelope, pubB64, 3, "stable");
      expect(verified.ok).toBe(true);
      if (verified.ok) {
        expect(verified.isNewer).toBe(true);
        expect(verified.manifest.versionCode).toBe(7);
        expect(verified.manifest.versionName).toBe("0.7.0");
        expect(verified.manifest.releaseNotes).toBe("Offline intranet test release");
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
