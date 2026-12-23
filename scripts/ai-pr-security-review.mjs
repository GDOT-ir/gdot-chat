#!/usr/bin/env node
// Automated AI security diff reviewer for gdot-chat pull requests.
// Zero external dependencies (uses Node 20 built-in fetch).
// Gracefully exits 0 when no AI provider/key is configured.

import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);

export const STICKY_MARKER = "<!-- gdot-ai-security-review -->";
export const DEFAULT_MAX_DIFF_CHARS = 48000;

const IGNORED_FILE_PATTERNS = [
  /(^|\/)package-lock\.json$/,
  /(^|\/)yarn\.lock$/,
  /(^|\/)pnpm-lock\.yaml$/,
  /\.lock$/,
  /\.min\.(js|css)$/,
  /\.sha256$/,
  /\.snap$/,
  /\.svg$/,
];

export const GDOT_SECURITY_SYSTEM_PROMPT = [
  "You are a senior application security reviewer auditing a pull request for gdot-chat (an E2EE messenger built with Expo/React Native, native Kotlin/Swift modules, and a .NET 11/PostgreSQL backend).",
  "Focus strictly on high-signal security bugs grounded in the diff:",
  "1. E2EE / Signal Protocol: forward secrecy, Sender Keys, Sealed Sender, prekeys, nonce/IV reuse, key zeroization, SQLCipher/KEK vault handling.",
  "2. Transport & Mobile Hardening: TLS pinning (Android/iOS/S2S), ATS/NSAllowsArbitraryLoads, allowBackup, Keychain kSecAttrSynchronizable=false, Secure Enclave/Keystore usage, screenshot protection.",
  "3. .NET API Security: missing [Authorize]/[RequireActiveDevice], split-scope JWT bypass, unauthenticated [AllowAnonymous] endpoints, rate-limit gaps, SQL injection, path traversal.",
  "4. Federation & SSRF: unvalidated peer URLs, DNS rebinding, missing signature/timestamp checks, hop/size limit bypasses.",
  "5. Secrets & CI Security: hardcoded keys/passwords, pull_request_target misuse, overly broad GITHUB_TOKEN permissions.",
  "Respond in concise Markdown with: (a) Verdict (`PASS`, `NEEDS REVIEW`, or `BLOCK`), (b) Concrete Findings (severity, file/line, exploit scenario, fix), or state clearly if no security issues were found. Never invent code not present in the diff.",
].join("\n");

export function shouldIgnoreDiffPath(filePath) {
  const normalized = filePath.replace(/\\/g, "/");
  return IGNORED_FILE_PATTERNS.some((re) => re.test(normalized));
}

export function filterAndCapDiff(rawDiff, maxChars = DEFAULT_MAX_DIFF_CHARS) {
  if (!rawDiff || !rawDiff.trim()) {
    return { diff: "", includedFiles: [], skippedFiles: [], truncated: false };
  }
  const chunks = rawDiff.split(/(?=^diff --git )/m).filter(Boolean);
  const includedFiles = [];
  const skippedFiles = [];
  const keptChunks = [];

  for (const chunk of chunks) {
    const m = chunk.match(/^diff --git a\/.+? b\/(.+)$/m);
    const filePath = m ? m[1].trim() : "unknown";
    if (shouldIgnoreDiffPath(filePath)) {
      skippedFiles.push(filePath);
      continue;
    }
    includedFiles.push(filePath);
    keptChunks.push(chunk);
  }

  let combined = keptChunks.join("");
  let truncated = false;
  if (combined.length > maxChars) {
    combined = combined.slice(0, maxChars) + "\n\n[... diff truncated to stay within review budget ...]";
    truncated = true;
  }
  return { diff: combined, includedFiles, skippedFiles, truncated };
}

export function resolveProviderConfig(env = process.env) {
  const apiKey = (env.AI_SECURITY_REVIEW_API_KEY || "").trim();
  if (apiKey) {
    const baseUrl = (env.AI_SECURITY_REVIEW_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "");
    const model = (env.AI_SECURITY_REVIEW_MODEL || "gpt-4o-mini").trim();
    return { provider: "openai-compatible", baseUrl, apiKey, model };
  }
  const useGhModels = (env.AI_SECURITY_REVIEW_USE_GITHUB_MODELS || "").toLowerCase() === "true";
  const ghToken = (env.GITHUB_TOKEN || "").trim();
  if (useGhModels && ghToken) {
    const model = (env.AI_SECURITY_REVIEW_MODEL || "gpt-4o-mini").trim();
    return { provider: "github-models", baseUrl: "https://models.inference.ai.azure.com", apiKey: ghToken, model };
  }
  return null;
}

export function buildSecurityPrompt({ diff, includedFiles, skippedFiles, truncated }) {
  const header = [
    `Reviewed files (${includedFiles.length}): ${includedFiles.join(", ") || "none"}`,
    skippedFiles.length > 0 ? `Skipped generated/lock files (${skippedFiles.length}): ${skippedFiles.join(", ")}` : null,
    truncated ? "Note: diff was truncated due to size cap." : null,
  ].filter(Boolean).join("\n");
  return `${header}\n\n\`\`\`diff\n${diff}\n\`\`\``;
}

export function findExistingCommentId(comments, marker = STICKY_MARKER) {
  if (!Array.isArray(comments)) return null;
  const match = comments.find((c) => typeof c?.body === "string" && c.body.includes(marker));
  return match && typeof match.id === "number" ? match.id : null;
}

export function formatCommentBody(reviewMarkdown, model) {
  return [
    STICKY_MARKER,
    "### Automated AI Security Review",
    `_Model: \`${model}\` — advisory check supplementing CodeQL, Semgrep, gitleaks, Trivy, and \`npm run security:check\`._`,
    "",
    reviewMarkdown.trim(),
  ].join("\n");
}

function readPrDiffFromGit(env = process.env) {
  const baseRef = env.GITHUB_BASE_REF || "main";
  return execFileSync("git", ["diff", `origin/${baseRef}...HEAD`], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
}

async function requestCompletion({ baseUrl, apiKey, model, userPrompt }, fetchImpl = fetch) {
  const res = await fetchImpl(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0.1,
      messages: [
        { role: "system", content: GDOT_SECURITY_SYSTEM_PROMPT },
        { role: "user", content: userPrompt },
      ],
    }),
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`AI provider returned HTTP ${res.status}: ${txt.slice(0, 400)}`);
  }
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) {
    throw new Error("AI provider returned an empty completion.");
  }
  return content;
}

async function upsertPrComment({ repo, prNumber, token, body }, fetchImpl = fetch) {
  const base = `https://api.github.com/repos/${repo}/issues/${prNumber}/comments`;
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "User-Agent": "gdot-ai-security-review",
    "Content-Type": "application/json",
  };
  const listRes = await fetchImpl(`${base}?per_page=100`, { headers });
  if (!listRes.ok) {
    throw new Error(`Failed to list PR comments (HTTP ${listRes.status})`);
  }
  const comments = await listRes.json();
  const existingId = findExistingCommentId(comments);

  const targetUrl = existingId
    ? `https://api.github.com/repos/${repo}/issues/comments/${existingId}`
    : base;
  const method = existingId ? "PATCH" : "POST";
  const writeRes = await fetchImpl(targetUrl, {
    method,
    headers,
    body: JSON.stringify({ body }),
  });
  if (!writeRes.ok) {
    throw new Error(`Failed to ${method} PR comment (HTTP ${writeRes.status})`);
  }
  return { action: existingId ? "updated" : "created", commentId: existingId };
}

export async function runReview({
  env = process.env,
  fetchImpl = fetch,
  getDiff = () => readPrDiffFromGit(env),
  log = (msg) => console.log(msg),
} = {}) {
  const provider = resolveProviderConfig(env);
  if (!provider) {
    log("AI security review skipped: no AI_SECURITY_REVIEW_API_KEY configured (and AI_SECURITY_REVIEW_USE_GITHUB_MODELS != true).");
    return { skipped: true, reason: "no-provider" };
  }

  const repo = env.GITHUB_REPOSITORY;
  const prNumber = env.PR_NUMBER;
  const ghToken = env.GITHUB_TOKEN;
  if (!repo || !prNumber || !ghToken) {
    log("AI security review skipped: missing GITHUB_REPOSITORY, PR_NUMBER, or GITHUB_TOKEN.");
    return { skipped: true, reason: "missing-pr-context" };
  }

  const filtered = filterAndCapDiff(getDiff());
  if (!filtered.diff) {
    log("AI security review skipped: no reviewable diff after filtering lockfiles/generated files.");
    return { skipped: true, reason: "empty-diff" };
  }

  const userPrompt = buildSecurityPrompt(filtered);
  const review = await requestCompletion({ ...provider, userPrompt }, fetchImpl);
  const body = formatCommentBody(review, provider.model);
  const posted = await upsertPrComment({ repo, prNumber, token: ghToken, body }, fetchImpl);
  log(`AI security review ${posted.action} comment on PR #${prNumber} using ${provider.provider} (${provider.model}).`);
  return { skipped: false, ...posted, provider: provider.provider, model: provider.model };
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isDirectRun) {
  runReview().catch((err) => {
    console.error(`AI security review failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
