import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// Static checks on the GitHub Actions workflows. Nothing here runs CI or touches git.
const repoRoot = path.resolve(__dirname, "..", "..");

type Step = { uses?: string; run?: string; if?: string; with?: Record<string, unknown>; env?: Record<string, string>; "working-directory"?: string };
type Job = { "runs-on"?: string; needs?: string | string[]; env?: Record<string, string>; steps: Step[] };
type Workflow = {
  on?: Record<string, unknown>;
  concurrency?: { group?: string; "cancel-in-progress"?: unknown };
  permissions?: Record<string, string>;
  jobs: Record<string, Job>;
};

function load(file: string): { raw: string; wf: Workflow } {
  const raw = readFileSync(path.join(repoRoot, ".github", "workflows", file), "utf8");
  return { raw, wf: parse(raw) as Workflow };
}

const usesOf = (job: Job, action: string) => job.steps.find((s) => s.uses?.startsWith(`${action}@`));
const runsOf = (job: Job) => job.steps.map((s) => s.run ?? "").join("\n");

describe.each(["ci.yml", "android.yml"])(".github/workflows/%s", (file) => {
  const { wf } = load(file);

  it("parses as YAML with jobs", () => {
    expect(wf).toBeTypeOf("object");
    expect(Object.keys(wf.jobs).length).toBeGreaterThan(0);
  });

  it("runs on push to main, pull requests and manual dispatch", () => {
    expect(wf.on).toBeDefined();
    expect(wf.on).toHaveProperty("push");
    expect((wf.on!.push as { branches: string[] }).branches).toEqual(["main"]);
    expect(wf.on).toHaveProperty("pull_request");
    expect(wf.on).toHaveProperty("workflow_dispatch");
  });

  it("uses read-only permissions and cancels superseded non-main runs", () => {
    expect(wf.permissions).toEqual({ contents: "read" });
    expect(wf.concurrency?.["cancel-in-progress"]).toBe("${{ github.ref != 'refs/heads/main' }}");
    expect(wf.concurrency?.group).toContain("github.ref");
  });

  it("pins every action to a major version and runs on ubuntu-latest", () => {
    for (const job of Object.values(wf.jobs)) {
      expect(job["runs-on"]).toBe("ubuntu-latest");
      for (const step of job.steps) {
        if (step.uses) expect(step.uses).toMatch(/^[\w.-]+\/[\w./-]+@v\d+$/);
      }
    }
  });
});

describe("ci.yml jobs", () => {
  const { wf } = load("ci.yml");

  it("defines client-checks, server-tests and server-e2e", () => {
    expect(Object.keys(wf.jobs).sort()).toEqual(["client-checks", "server-e2e", "server-tests"]);
  });

  it("client-checks runs type-check, lint, vitest and jest on Node 20", () => {
    const job = wf.jobs["client-checks"]!;
    expect(usesOf(job, "actions/setup-node")?.with).toMatchObject({ "node-version": 20, cache: "npm" });
    const runs = runsOf(job);
    for (const cmd of ["npm ci", "npx tsc --noEmit", "npm run lint", "npm test", "npm run test:ui"]) {
      expect(runs).toContain(cmd);
    }
    expect(job.env?.EXPO_PUBLIC_API_URL).toBe("http://127.0.0.1:5066/v1");
  });

  it("server-tests restores, builds and tests the .NET 8 solution", () => {
    const job = wf.jobs["server-tests"]!;
    expect(usesOf(job, "actions/setup-dotnet")?.with).toMatchObject({ "dotnet-version": "8.0.x" });
    const runs = runsOf(job);
    expect(runs).toContain("dotnet restore server/GdotChat.slnx");
    expect(runs).toContain("dotnet build server/GdotChat.slnx --no-restore --configuration Release");
    expect(runs).toContain("dotnet test server/GdotChat.slnx --no-build --configuration Release");
  });

  it("server-e2e lets the E2E harness start its own API and Postgres", () => {
    const job = wf.jobs["server-e2e"]!;
    expect(usesOf(job, "actions/setup-node")?.with).toMatchObject({ "node-version": 20 });
    expect(usesOf(job, "actions/setup-dotnet")?.with).toMatchObject({ "dotnet-version": "8.0.x" });
    expect(runsOf(job)).toContain("npm run test:server-e2e");
    // Setting this would skip global-setup's throwaway Postgres/API startup.
    expect(JSON.stringify(job)).not.toContain("GDOT_SERVER_E2E_API_URL:");
    const upload = job.steps.find((s) => s.uses?.startsWith("actions/upload-artifact@"));
    expect(upload?.if).toBe("failure()");
  });
});

describe("android.yml jobs", () => {
  const { wf, raw } = load("android.yml");

  it("defines android-build and android-emulator", () => {
    expect(Object.keys(wf.jobs).sort()).toEqual(["android-build", "android-emulator"]);
  });

  it("android-build prebuilds (android/ is generated), assembles debug and uploads the APK", () => {
    const job = wf.jobs["android-build"]!;
    expect(usesOf(job, "actions/setup-java")?.with).toMatchObject({ distribution: "temurin", "java-version": 17 });
    expect(usesOf(job, "gradle/actions/setup-gradle")).toBeDefined();
    const runs = runsOf(job);
    expect(runs).toContain("npm ci");
    expect(runs).toContain("npx expo prebuild --platform android");
    const gradle = job.steps.find((s) => s.run?.includes("./gradlew assembleIntranetDebug --no-daemon"));
    expect(gradle?.["working-directory"]).toBe("android");
    expect(runs).toContain("npm run check:android-abis");
    const upload = job.steps.find((s) => s.uses?.startsWith("actions/upload-artifact@"));
    expect(upload?.with).toMatchObject({ path: "android/app/build/outputs/apk/intranet/debug/app-intranet-debug.apk" });
    expect(raw).toContain("EXPO_PUBLIC_API_URL: http://10.0.2.2:5066/v1");
  });

  it("android-emulator enables KVM, boots API 34 x86_64 and checks the app starts without a crash", () => {
    const job = wf.jobs["android-emulator"]!;
    expect(job.needs).toBe("android-build");
    expect(runsOf(job)).toContain("/dev/kvm");
    const emu = usesOf(job, "reactivecircus/android-emulator-runner");
    expect(emu?.with).toMatchObject({ "api-level": 34, arch: "x86_64", target: "default" });
    const script = String(emu?.with?.script ?? "");
    expect(script).toContain("adb install");
    expect(script).toContain("com.gdotchat.app/.MainActivity");
    expect(script).toContain("pidof com.gdotchat.app");
    expect(script).toContain("FATAL EXCEPTION");
    const upload = job.steps.find((s) => s.uses?.startsWith("actions/upload-artifact@"));
    expect(upload?.if).toBe("failure()");
  });
});
