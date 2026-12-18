import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../..");
const GEN_SCRIPT = path.join(REPO_ROOT, "tools/build/generate-release-keystore.sh");
const BUILD_SCRIPT = path.join(REPO_ROOT, "tools/build/build-release-apk.sh");

const tempDirs: string[] = [];

function makeExternalTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gdot-r5a-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("tools/build/ release scripts", () => {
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
    const env = {
      ...process.env,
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
    expect(stdout).toMatch(/SHA256:\s+[0-9A-F:]{20,}/);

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
    execFileSync("bash", [GEN_SCRIPT, ksPath, "--alias", "gdot-check"], {
      env: {
        ...process.env,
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
  });
});
