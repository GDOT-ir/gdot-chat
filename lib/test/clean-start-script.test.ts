import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Exercises scripts/clean-start.sh only in modes that change nothing
// (--dry-run, --help, invalid flags), so no service, container or device is touched.
const repoRoot = path.resolve(__dirname, "..", "..");
const script = path.join(repoRoot, "scripts", "clean-start.sh");

function run(args: string[], cwd: string = repoRoot) {
  const result = spawnSync("bash", [script, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("scripts/clean-start.sh", () => {
  it("--dry-run prints the full clean sequence and exits 0", () => {
    const r = run(["--dry-run"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("dry run");
    expect(r.stdout).toContain("docker compose down -v");
    expect(r.stdout).toContain("docker compose up -d");
    expect(r.stdout).toContain("dotnet run --project GdotChat.Api");
    expect(r.stdout).toContain("expo start --dev-client --clear --port 8081");
    expect(r.stdout).toContain("-avd Pixel_10_Pro_XL");
    expect(r.stdout).toContain("adb reverse");
    expect(r.stdout).toContain("com.amirmatin.GDOTchat");
  });

  it("--dry-run works from any working directory", () => {
    const r = run(["--dry-run"], "/tmp");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`repo: ${repoRoot}`);
  });

  it("--dry-run honours --no-wipe-server, --no-emulator, --rebuild and --avd", () => {
    const r = run(["--dry-run", "--no-wipe-server", "--no-emulator", "--rebuild"]);
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain("(cd server && docker compose down -v)");
    expect(r.stdout).toContain("--no-wipe-server");
    expect(r.stdout).toContain("skip booting the emulator");
    expect(r.stdout).toContain("gradlew assembleIntranetDebug");

    const avd = run(["--dry-run", "--avd", "Some_Other_AVD"]);
    expect(avd.status).toBe(0);
    expect(avd.stdout).toContain("-avd Some_Other_AVD");
    expect(avd.stdout).not.toContain("-avd Pixel_10_Pro_XL");
  });

  it.each([["--help"], ["-h"]])("%s prints usage and exits 0", (flag) => {
    const r = run([flag]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("Usage:");
    expect(r.stdout).toContain("--dry-run");
  });

  it("rejects an unknown flag with a non-zero exit", () => {
    const r = run(["--bogus-flag"]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("unknown option '--bogus-flag'");
  });

  it("rejects --avd without a name", () => {
    const r = run(["--dry-run", "--avd"]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("--avd needs a name");
  });
});
