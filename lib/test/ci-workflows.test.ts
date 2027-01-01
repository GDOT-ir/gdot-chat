import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// Static checks on the GitHub Actions workflows. Nothing here runs CI or touches git.
const repoRoot = path.resolve(__dirname, "..", "..");

type Step = { name?: string; uses?: string; run?: string; if?: string; with?: Record<string, unknown>; env?: Record<string, string>; "working-directory"?: string };
type Job = { "runs-on"?: string; needs?: string | string[]; if?: string; permissions?: Record<string, string>; env?: Record<string, string>; steps: Step[] };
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

  it("pins every action to a full commit SHA and runs on ubuntu-latest", () => {
    for (const job of Object.values(wf.jobs)) {
      expect(job["runs-on"]).toBe("ubuntu-latest");
      for (const step of job.steps) {
        if (step.uses) expect(step.uses).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
      }
    }
  });
});

describe("ci.yml jobs", () => {
  const { wf } = load("ci.yml");

  it("defines client-checks, server-tests and server-e2e", () => {
    expect(Object.keys(wf.jobs).sort()).toEqual(["client-checks", "native-integration", "server-e2e", "server-tests"]);
  });

  it("client-checks runs type-check, lint, vitest and jest on Node 20", () => {
    const job = wf.jobs["client-checks"]!;
    expect(usesOf(job, "actions/setup-node")?.with).toMatchObject({ "node-version": 22, cache: "npm" });
    const runs = runsOf(job);
    for (const cmd of ["npm ci", "npx tsc --noEmit", "npm run lint", "npm run test:client", "npm run test:ui"]) {
      expect(runs).toContain(cmd);
    }
    expect(job.env?.EXPO_PUBLIC_API_URL).toBe("http://127.0.0.1:5066/v1");
  });

  it("server-tests restores, builds and tests the .NET 11 solution", () => {
    const job = wf.jobs["server-tests"]!;
    expect(usesOf(job, "actions/setup-dotnet")?.with).toMatchObject({ "dotnet-version": "11.0.x" });
    const runs = runsOf(job);
    expect(runs).toContain("dotnet restore server/GdotChat.slnx");
    expect(runs).toContain("dotnet build server/GdotChat.slnx --no-restore --configuration Release");
    expect(runs).toContain("dotnet test server/GdotChat.slnx --no-build --configuration Release");
  });

  it("server-e2e lets the E2E harness start its own API and Postgres", () => {
    const job = wf.jobs["server-e2e"]!;
    expect(usesOf(job, "actions/setup-node")?.with).toMatchObject({ "node-version": 22 });
    expect(usesOf(job, "actions/setup-dotnet")?.with).toMatchObject({ "dotnet-version": "11.0.x" });
    expect(runsOf(job)).toContain("npm run test:server-e2e");
    // Setting this would skip global-setup's throwaway Postgres/API startup.
    expect(JSON.stringify(job)).not.toContain("GDOT_SERVER_E2E_API_URL:");
    const upload = job.steps.find((s) => s.uses?.startsWith("actions/upload-artifact@"));
    expect(upload?.if).toBe("failure()");
  });

  it("native-integration prebuilds android/ and ios/, fills the libsignal Gradle cache and runs the env-dependent tests", () => {
    const job = wf.jobs["native-integration"]! as Job & {
      services?: Record<string, { image?: string; ports?: string[]; options?: string }>;
    };
    expect(usesOf(job, "actions/setup-node")?.with).toMatchObject({ "node-version": 22, cache: "npm" });
    expect(usesOf(job, "actions/setup-java")?.with).toMatchObject({ distribution: "temurin", "java-version": 17 });
    expect(usesOf(job, "gradle/actions/setup-gradle")).toBeDefined();
    const runs = runsOf(job);
    expect(runs).toContain("npm ci");
    expect(runs).toContain("npx expo prebuild --platform android --no-install");
    expect(runs).toContain("npx expo prebuild --platform ios --no-install");
    expect(runs).toContain("./gradlew :gdot-libsignal:verifyLibSignalChecksums --no-daemon");
    expect(runs).toContain("tools/build/verify-libsignal-hashes.sh --fetch");
    expect(runs).toContain("npm run test:native");
    const pg = job.services?.postgres;
    expect(pg?.image).toBe("postgres:16");
    expect(pg?.ports).toContain("5432:5432");
    expect(pg?.options).toContain("--health-cmd");
    expect(job.env?.PGUSER).toBe("gdot");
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

  it("android-build creates a throwaway keystore, masks its password and builds the intranet release APK", () => {
    const job = wf.jobs["android-build"]!;
    const names = job.steps.map((st) => st.name ?? "");
    const gen = job.steps.find((st) => st.name === "Generate throwaway release keystore (CI only)");
    expect(gen).toBeDefined();
    const genRun = gen?.run ?? "";
    expect(genRun).toContain("$RUNNER_TEMP/gdot-ci-throwaway-signing");
    expect(genRun).toContain("/dev/urandom");
    expect(genRun).toContain("keytool -genkeypair");
    expect(genRun).toContain("::add-mask::$store_pw");
    for (const v of [
      "GDOT_RELEASE_STORE_FILE=",
      "GDOT_RELEASE_STORE_PASSWORD=",
      "GDOT_RELEASE_KEY_ALIAS=",
      "GDOT_RELEASE_KEY_PASSWORD=",
    ]) {
      expect(genRun).toContain(v);
    }
    // No repository secret is used for the throwaway key.
    expect(raw).not.toContain("secrets.");

    const release = job.steps.find((st) => st.name === "Assemble release APK (intranet flavor, throwaway signature)");
    expect(release?.run).toContain("./gradlew assembleIntranetRelease --no-daemon");
    expect(release?.env?.EXPO_PUBLIC_API_URL).toMatch(/^https:\/\//);
    // Release builds block on a missing key-transparency key, so CI supplies a throwaway public key.
    expect(release?.env?.EXPO_PUBLIC_KT_PUBLIC_KEY).toBe("${{ steps.ci_kt_key.outputs.public_key }}");
    expect(job.steps.find((st) => st.name === "Generate a throwaway key-transparency public key (CI only)")?.run).toContain(
      "ed25519",
    );
    // The keystore step runs before the release build.
    expect(names.indexOf("Generate throwaway release keystore (CI only)")).toBeLessThan(
      names.indexOf("Assemble release APK (intranet flavor, throwaway signature)"),
    );

    const cleanup = job.steps.find((st) => st.name === "Delete throwaway release keystore");
    expect(cleanup?.if).toBe("always()");
    expect(cleanup?.run).toContain('rm -rf "$RUNNER_TEMP/gdot-ci-throwaway-signing"');

    // The release APK is only handed to the emulator job, briefly, and labelled CI-only.
    const releaseUpload = job.steps.find(
      (st) => st.uses?.startsWith("actions/upload-artifact@") && String(st.with?.name ?? "").includes("release"),
    );
    expect(releaseUpload?.with?.name).toBe("ci-only-throwaway-signature-release-apk-not-for-distribution");
    expect(releaseUpload?.with?.["retention-days"]).toBe(1);
    expect(String(releaseUpload?.with?.path)).toBe(
      "android/app/build/outputs/apk/intranet/release/app-intranet-universal-release.apk",
    );
    // The keystore itself is never uploaded.
    for (const st of job.steps.filter((x) => x.uses?.startsWith("actions/upload-artifact@"))) {
      expect(String(st.with?.path ?? "")).not.toContain("throwaway-signing");
      expect(String(st.with?.path ?? "")).not.toContain(".jks");
    }
  });

  it("android-emulator smoke-tests the release APK and checks the app's own first screen", () => {
    const job = wf.jobs["android-emulator"]!;
    expect(job.needs).toBe("android-build");
    expect(runsOf(job)).toContain("/dev/kvm");
    const emu = usesOf(job, "reactivecircus/android-emulator-runner");
    expect(emu?.with).toMatchObject({ "api-level": 34, arch: "x86_64", target: "default" });
    const script = String(emu?.with?.script ?? "");
    const build = wf.jobs["android-build"]!;
    const releaseUpload = build.steps.find(
      (st) => st.uses?.startsWith("actions/upload-artifact@") && String(st.with?.name ?? "").includes("release"),
    );
    const download = usesOf(job, "actions/download-artifact");
    expect(download?.with?.name).toBe(releaseUpload?.with?.name);
    const uploadedName = String(releaseUpload?.with?.path ?? "").split("/").pop();
    expect(uploadedName).toBe("app-intranet-universal-release.apk");
    expect(script).toContain(`bash scripts/android-release-smoke.sh ${String(download?.with?.path)}/${uploadedName}`);
    expect(script).not.toContain("app-intranet-debug.apk");

    const smoke = readFileSync(path.join(repoRoot, "scripts", "android-release-smoke.sh"), "utf8");
    expect(smoke).toContain("adb install -r");
    expect(smoke).toContain("com.gdotchat.app");
    expect(smoke).toContain("pidof");
    expect(smoke).toContain("FATAL EXCEPTION");
    expect(smoke).toContain("AndroidRuntime");
    expect(smoke).toContain("topResumedActivity");
    expect(smoke).toContain("DevLauncher");
    expect(smoke).toContain("uiautomator dump");
    expect(smoke).toContain('FIRST_SCREEN_ID="login-register-link"');

    const upload = job.steps.find((st) => st.uses?.startsWith("actions/upload-artifact@"));
    expect(upload?.if).toBe("failure()");
    expect(String(upload?.with?.path)).toContain("logcat.txt");
    expect(String(upload?.with?.path)).toContain("ui-dump.xml");
  });
});

describe.each(["security.yml", "codeql.yml"])(".github/workflows/%s", (file) => {
  const { wf } = load(file);

  it("runs on push to main, pull_request, weekly schedule, and workflow_dispatch", () => {
    expect(wf.on).toHaveProperty("push");
    expect((wf.on!.push as { branches: string[] }).branches).toEqual(["main"]);
    expect(wf.on).toHaveProperty("pull_request");
    expect(wf.on).toHaveProperty("schedule");
    expect(wf.on).toHaveProperty("workflow_dispatch");
  });

  it("uses least-privilege read-only top-level permissions and cancels superseded non-main runs", () => {
    expect(wf.permissions).toEqual({ contents: "read" });
    expect(wf.concurrency?.["cancel-in-progress"]).toBe("${{ github.ref != 'refs/heads/main' }}");
  });

  it("never uses pull_request_target and pins every action to a full commit SHA", () => {
    expect(wf.on).not.toHaveProperty("pull_request_target");
    for (const job of Object.values(wf.jobs)) {
      expect(job["runs-on"]).toBe("ubuntu-latest");
      for (const step of job.steps) {
        if (step.uses) expect(step.uses).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
      }
    }
  });
});

describe("security.yml jobs", () => {
  const { wf } = load("security.yml");

  it("defines secret-scan, semgrep, dependency-audit, container-and-iac-scan, and gdot-security-gate", () => {
    expect(Object.keys(wf.jobs).sort()).toEqual([
      "container-and-iac-scan",
      "dependency-audit",
      "gdot-security-gate",
      "secret-scan",
      "semgrep",
    ]);
  });

  it("runs gitleaks with full history and custom .gitleaks.toml", () => {
    const job = wf.jobs["secret-scan"]!;
    expect(usesOf(job, "actions/checkout")?.with).toMatchObject({ "fetch-depth": 0 });
    expect(job.permissions).toEqual({ contents: "read" });
    expect(usesOf(job, "gitleaks/gitleaks-action")).toBeUndefined();
    const install = job.steps.find((step) => step.name === "Install gitleaks CLI");
    expect(install?.env?.GITLEAKS_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(install?.env?.GITLEAKS_SHA256).toMatch(/^[0-9a-f]{64}$/);
    expect(install?.run).toContain("https://github.com/gitleaks/gitleaks/releases/download/");
    expect(install?.run).toContain("sha256sum --check --strict");
    const scan = job.steps.find((step) => step.name === "Run gitleaks");
    expect(scan?.run).toContain("gitleaks git .");
    expect(scan?.run).toContain("--config .gitleaks.toml");
    expect(scan?.run).toContain("--gitleaks-ignore-path .");
    expect(scan?.run).toContain('--log-opts="--full-history HEAD"');
    expect(scan?.run).toContain("--redact");
    expect(scan?.run).toContain("--exit-code 1");
  });

  it("runs Semgrep custom rules + SARIF upload and Trivy on deploy/ + Dockerfile + image", () => {
    const semgrep = wf.jobs["semgrep"]!;
    expect(semgrep.permissions).toEqual({ contents: "read", "security-events": "write" });
    expect(runsOf(semgrep)).toContain(".semgrep/gdot-security.yml");
    expect(usesOf(semgrep, "github/codeql-action/upload-sarif")?.uses).toMatch(/@[0-9a-f]{40}$/);

    const trivy = wf.jobs["container-and-iac-scan"]!;
    expect(trivy.permissions).toEqual({ contents: "read", "security-events": "write" });
    expect(JSON.stringify(trivy)).toContain("server/GdotChat.Api/Dockerfile");
    expect(usesOf(trivy, "aquasecurity/trivy-action")).toBeDefined();
  });

  it("audits npm and each .NET csproj and runs npm run security:check", () => {
    const dep = wf.jobs["dependency-audit"]!;
    expect(runsOf(dep)).toContain("npm audit --omit=dev");
    expect(runsOf(dep)).toContain("server/GdotChat.Api/GdotChat.Api.csproj");
    expect(runsOf(dep)).not.toContain("dotnet list \"server/GdotChat.slnx\"");
    expect(runsOf(wf.jobs["gdot-security-gate"]!)).toContain("npm run security:check");
  });
});

describe("codeql.yml", () => {
  const { raw, wf } = load("codeql.yml");

  it("analyzes javascript-typescript and csharp building GdotChat.Api.csproj on CodeQL v4", () => {
    expect(raw).toContain("javascript-typescript");
    expect(raw).toContain("csharp");
    expect(raw).toContain("server/GdotChat.Api/GdotChat.Api.csproj");
    const job = wf.jobs["analyze"]!;
    expect(usesOf(job, "github/codeql-action/init")?.uses).toMatch(/^github\/codeql-action\/init@[0-9a-f]{40}$/);
    expect(usesOf(job, "github/codeql-action/analyze")?.uses).toMatch(/^github\/codeql-action\/analyze@[0-9a-f]{40}$/);
  });
});

describe("ai-security-review.yml", () => {
  const { wf } = load("ai-security-review.yml");

  it("uses pull_request (never pull_request_target) and guards against fork PRs", () => {
    expect(wf.on).toHaveProperty("pull_request");
    expect(wf.on).not.toHaveProperty("pull_request_target");
    const job = wf.jobs["ai-review"]!;
    expect(job.if).toBe("github.event.pull_request.head.repo.full_name == github.repository");
    expect(job.permissions).toEqual({ contents: "read", "pull-requests": "write", models: "read" });
    expect(runsOf(job)).toContain("node scripts/ai-pr-security-review.mjs");
    for (const step of job.steps) {
      if (step.uses) expect(step.uses).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
    }
  });
});
