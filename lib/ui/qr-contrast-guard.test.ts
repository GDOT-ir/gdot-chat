/**
 * FEAT-51 Guard #4: every <QRCode> in app/ and components/ must render dark-on-light
 * (never dark-mode-inverting colors.text foreground or surface/background tokens).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "..", "..");

const FORBIDDEN_QR_COLOR_TOKENS = [
  "colors.text",
  "colors.textMuted",
  "colors.surface",
  "colors.surfaceElevated",
  "colors.background",
  "colors.onTint",
  "colors.qrBackground",
];

const FORBIDDEN_QR_BG_TOKENS = [
  "colors.surface",
  "colors.surfaceElevated",
  "colors.background",
  "colors.card",
  "colors.inputFill",
  "colors.text",
  "colors.textMuted",
];

function walkTsx(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (entry === "node_modules" || entry === "__tests__") continue;
      walkTsx(full, out);
    } else if (entry.endsWith(".tsx")) {
      out.push(full);
    }
  }
  return out;
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, "");
}

function extractQrTags(src: string): { tag: string; line: number }[] {
  const results: { tag: string; line: number }[] = [];
  const re = /<QRCode\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const start = m.index;
    let i = start + m[0].length;
    let braceDepth = 0;
    while (i < src.length) {
      const ch = src[i];
      if (ch === "{") braceDepth++;
      else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
      else if (ch === ">" && braceDepth === 0) {
        i++;
        break;
      }
      i++;
    }
    const line = src.slice(0, start).split("\n").length;
    results.push({ tag: src.slice(start, i), line });
  }
  return results;
}

function checkQrPropToken(
  tag: string,
  propName: string,
  forbiddenTokens: string[],
): string | null {
  const re = new RegExp("\\b" + propName + "\\s*=\\s*\\{([^}]+)\\}");
  const m = re.exec(tag);
  if (!m) return null;
  const expr = m[1]!.replace(/\s+/g, "");
  for (const tok of forbiddenTokens) {
    if (expr === tok || expr.startsWith(tok + "?") || expr.includes("?" + tok) || expr.includes(":" + tok)) {
      return tok;
    }
  }
  return null;
}

export function findQrContrastViolations(src: string, fileLabel: string): string[] {
  const cleaned = stripComments(src);
  const violations: string[] = [];
  for (const { tag, line } of extractQrTags(cleaned)) {
    const badColor = checkQrPropToken(tag, "color", FORBIDDEN_QR_COLOR_TOKENS);
    if (badColor) {
      violations.push(fileLabel + ":" + line + " <QRCode color={" + badColor + "}> inverts in dark mode");
    }
    const badBg = checkQrPropToken(tag, "backgroundColor", FORBIDDEN_QR_BG_TOKENS);
    if (badBg) {
      violations.push(fileLabel + ":" + line + " <QRCode backgroundColor={" + badBg + "}> breaks dark-mode quiet zone");
    }
  }
  return violations;
}

function hasQrBackgroundQuietZone(src: string): boolean {
  return src.includes("colors.qrBackground");
}

describe("FEAT-51 Guard #4: dark-on-light <QRCode> contrast guard", () => {
  it("every <QRCode> under app/ and components/ renders dark-on-light with colors.qrBackground", () => {
    const dirs = [path.join(REPO_ROOT, "app"), path.join(REPO_ROOT, "components")];
    const files = dirs.flatMap((d) => walkTsx(d));
    const violations: string[] = [];
    let qrFileCount = 0;

    for (const file of files) {
      const rel = path.relative(REPO_ROOT, file).replace(/\\/g, "/");
      const src = readFileSync(file, "utf8");
      if (!/<QRCode\b/.test(stripComments(src))) continue;
      qrFileCount++;
      violations.push(...findQrContrastViolations(src, rel));
      if (!hasQrBackgroundQuietZone(src)) {
        violations.push(rel + " renders <QRCode> without colors.qrBackground quiet zone");
      }
    }

    expect(qrFileCount).toBeGreaterThanOrEqual(4);
    expect(violations).toEqual([]);
  });

  it("catches inverted dark-mode QR props and allows dark-on-light usage", () => {
    const bad = [
      "<QRCode",
      "  value={link}",
      "  size={220}",
      "  color={colors.text}",
      "  backgroundColor={colors.surfaceElevated}",
      "/>",
    ].join("\n");
    expect(findQrContrastViolations(bad, "bad.tsx")).toHaveLength(2);

    const good = [
      "<View style={{ backgroundColor: colors.qrBackground }}>",
      "  <QRCode value={link} size={220} />",
      "</View>",
    ].join("\n");
    expect(findQrContrastViolations(good, "good.tsx")).toEqual([]);
    expect(hasQrBackgroundQuietZone(good)).toBe(true);
  });
});
