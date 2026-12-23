import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import {
  auditControllerSource,
  auditLibsignalManifest,
  auditTrackedFiles,
  parseArgs,
} from "../../scripts/security-check.mjs";
import {
  filterAndCapDiff,
  findExistingCommentId,
  formatCommentBody,
  resolveProviderConfig,
  runReview,
  STICKY_MARKER,
} from "../../scripts/ai-pr-security-review.mjs";

const repoRoot = path.resolve(__dirname, "..", "..");
const tempDirs: string[] = [];
const testEnv = (vars: Record<string, string>) => vars as unknown as NodeJS.ProcessEnv;

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("D-08 security config files", () => {
  it("dependabot.yml covers npm, nuget, github-actions, and docker", () => {
    const raw = readFileSync(path.join(repoRoot, ".github/dependabot.yml"), "utf8");
    const cfg = parse(raw) as { version: number; updates: { "package-ecosystem": string; directory: string }[] };
    expect(cfg.version).toBe(2);
    const pairs = cfg.updates.map((u) => `${u["package-ecosystem"]}:${u.directory}`);
    expect(pairs).toContain("npm:/");
    expect(pairs).toContain("nuget:/server");
    expect(pairs).toContain("github-actions:/");
    expect(pairs).toContain("docker:/server/GdotChat.Api");
  });

  it(".semgrep/gdot-security.yml defines valid custom GDOT rules", () => {
    const raw = readFileSync(path.join(repoRoot, ".semgrep/gdot-security.yml"), "utf8");
    const cfg = parse(raw) as { rules: { id: string; severity: string; message: string }[] };
    expect(Array.isArray(cfg.rules)).toBe(true);
    expect(cfg.rules.length).toBeGreaterThanOrEqual(8);
    const ids = cfg.rules.map((r) => r.id);
    expect(ids).toContain("gdot-no-dangerously-set-inner-html");
    expect(ids).toContain("gdot-dotnet-disable-cert-validation");
    expect(ids).toContain("gdot-android-allow-backup-true");
    expect(ids).toContain("gdot-ios-ats-arbitrary-loads");
  });

  it(".gitleaks.toml extends default rules and includes GDOT-specific rules", () => {
    const raw = readFileSync(path.join(repoRoot, ".gitleaks.toml"), "utf8");
    expect(raw).toContain("useDefault = true");
    expect(raw).toContain("gdot-private-key-block");
    expect(raw).toContain("gdot-jwt-secret-assignment");
    expect(raw).toContain("gdot-android-keystore-password");
  });

  it("PR template and docs/SECURITY_CI.md exist with required guidance", () => {
    const pr = readFileSync(path.join(repoRoot, ".github/pull_request_template.md"), "utf8");
    expect(pr).toContain("npm run security:check");
    expect(pr).toContain("[RequireActiveDevice]");
    const doc = readFileSync(path.join(repoRoot, "docs/SECURITY_CI.md"), "utf8");
    expect(doc).toContain("pull_request_target");
    expect(doc).toContain("Dependabot alerts");
  });
});

describe("scripts/security-check.mjs helpers", () => {
  it("parseArgs handles flags", () => {
    expect(parseArgs([])).toEqual({ json: false, skipVitest: false, skipDotnet: false });
    expect(parseArgs(["--static-only", "--json"])).toEqual({ json: true, skipVitest: true, skipDotnet: true });
  });

  it("auditTrackedFiles flags secrets/envs while allowing *.env.example", () => {
    const issues = auditTrackedFiles([
      ".env.example",
      "server/.env.example",
      "deploy/.env.prod.example",
      "server/.env",
      "release.jks",
      "keys/apns.pem",
      "src/app.ts",
    ]);
    expect(issues).toHaveLength(3);
    expect(issues.join("\n")).toContain("server/.env");
    expect(issues.join("\n")).toContain("release.jks");
    expect(issues.join("\n")).toContain("keys/apns.pem");
  });

  it("auditLibsignalManifest validates SHA-256 format and count", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "gdot-sec-"));
    tempDirs.push(dir);
    const bad = path.join(dir, "bad.sha256");
    writeFileSync(bad, "not-a-hash  org/signal/a.jar\n", "utf8");
    expect(auditLibsignalManifest(bad, 1).length).toBeGreaterThan(0);
  });

  it("auditControllerSource enforces Authorize / allowlist / action-level auth", () => {
    expect(
      auditControllerSource(
        "GoodController.cs",
        "[Authorize]\npublic sealed class GoodController : ControllerBase { [HttpGet] public void Get() {} }"
      )
    ).toEqual([]);

    expect(
      auditControllerSource(
        "RogueAnonController.cs",
        "[AllowAnonymous]\npublic class RogueAnonController : ControllerBase {}"
      )
    ).toHaveLength(1);

    expect(
      auditControllerSource(
        "S2SFederationController.cs",
        "[AllowAnonymous]\npublic sealed class S2SFederationController : ControllerBase {}"
      )
    ).toEqual(["S2SFederationController.cs (S2SFederationController): missing required filter S2SAuthFilter"]);

    expect(
      auditControllerSource(
        "MixedController.cs",
        "public class MixedController : ControllerBase {\n[HttpGet(\"open\")]\npublic void Open() {}\n}"
      )
    ).toHaveLength(1);
  });
});

describe("scripts/ai-pr-security-review.mjs helpers", () => {
  it("filterAndCapDiff skips lockfiles and caps size", () => {
    const raw = [
      "diff --git a/package-lock.json b/package-lock.json\n+huge lockfile",
      "diff --git a/lib/crypto/foo.ts b/lib/crypto/foo.ts\n+const x = 1;",
    ].join("\n");
    const res = filterAndCapDiff(raw, 40);
    expect(res.skippedFiles).toEqual(["package-lock.json"]);
    expect(res.includedFiles).toEqual(["lib/crypto/foo.ts"]);
    expect(res.truncated).toBe(true);
    expect(res.diff).toContain("truncated");
  });

  it("resolveProviderConfig supports custom API key, GitHub Models, or null", () => {
    expect(resolveProviderConfig(testEnv({}))).toBeNull();
    expect(
      resolveProviderConfig(testEnv({
        AI_SECURITY_REVIEW_API_KEY: "test-token",
        AI_SECURITY_REVIEW_BASE_URL: "https://api.x.ai/v1/",
        AI_SECURITY_REVIEW_MODEL: "grok-4",
      }))
    ).toEqual({
      provider: "openai-compatible",
      baseUrl: "https://api.x.ai/v1",
      apiKey: "test-token",
      model: "grok-4",
    });
    expect(
      resolveProviderConfig(testEnv({
        AI_SECURITY_REVIEW_USE_GITHUB_MODELS: "true",
        GITHUB_TOKEN: "gh-tok",
      }))
    ).toMatchObject({ provider: "github-models", baseUrl: "https://models.inference.ai.azure.com" });
  });

  it("findExistingCommentId locates the sticky marker comment", () => {
    expect(findExistingCommentId([{ id: 1, body: "hi" }, { id: 42, body: formatCommentBody("PASS", "m") }])).toBe(42);
    expect(findExistingCommentId([{ id: 1, body: "hi" }])).toBeNull();
  });

  it("runReview skips cleanly when no provider is configured", async () => {
    const fetchMock = vi.fn();
    const res = await runReview({ env: testEnv({}), fetchImpl: fetchMock, log: () => {} });
    expect(res).toEqual({ skipped: true, reason: "no-provider" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("runReview creates then updates sticky PR comment using mocked fetch", async () => {
    const calls: { url: string; method?: string; body?: string }[] = [];
    let existingComments: { id: number; body: string }[] = [];

    const fetchMock = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const bodyStr = typeof init?.body === "string" ? init.body : undefined;
      calls.push({ url, method: init?.method, body: bodyStr });
      if (url.endsWith("/chat/completions")) {
        return new Response(JSON.stringify({ choices: [{ message: { content: "Verdict: PASS" } }] }), { status: 200 });
      }
      if (url.includes("?per_page=100")) {
        return new Response(JSON.stringify(existingComments), { status: 200 });
      }
      if (init?.method === "POST") {
        const parsed = JSON.parse(bodyStr!) as { body: string };
        existingComments = [{ id: 99, body: parsed.body }];
        return new Response(JSON.stringify({ id: 99 }), { status: 201 });
      }
      if (init?.method === "PATCH") {
        return new Response(JSON.stringify({ id: 99 }), { status: 200 });
      }
      return new Response("unexpected", { status: 500 });
    });

    const env = testEnv({
      AI_SECURITY_REVIEW_API_KEY: "k",
      GITHUB_REPOSITORY: "owner/repo",
      PR_NUMBER: "7",
      GITHUB_TOKEN: "gh",
    });
    const diff = "diff --git a/server/Foo.cs b/server/Foo.cs\n+// ok";

    const first = await runReview({ env, fetchImpl: fetchMock, getDiff: () => diff, log: () => {} });
    expect(first).toMatchObject({ skipped: false, action: "created" });
    expect(existingComments[0]!.body).toContain(STICKY_MARKER);

    const second = await runReview({ env, fetchImpl: fetchMock, getDiff: () => diff, log: () => {} });
    expect(second).toMatchObject({ skipped: false, action: "updated", commentId: 99 });
    expect(calls.some((c) => c.method === "PATCH" && c.url.endsWith("/comments/99"))).toBe(true);
  });
});
