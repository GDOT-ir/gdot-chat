/**
 * i18n raw UI string guard:
 * Reuses extractVisibleText from jargon-guard.ts so no new raw user-visible
 * English literal is added to app/ or components/ outside locales/.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { extractVisibleText, normalizeVisibleText, type VisibleText } from "@/lib/security/jargon-guard";

export interface RawUiAllowEntry {
  file: string;
  texts: readonly string[];
  reason: string;
}

/** Explicit non-UI / technical format placeholders that should not be translated. */
export const RAW_UI_ALLOWLIST: readonly RawUiAllowEntry[] = [
  { file: "app/ChatRoom.tsx", texts: ["chat-record-hint"], reason: "Internal testID / hint identifier." },
  { file: "app/GroupRoom.tsx", texts: ["group-record-hint"], reason: "Internal testID / hint identifier." },
  { file: "app/CreateGroup.tsx", texts: ["none"], reason: "Internal accessibility/input mode token." },
  { file: "app/contact-qr.tsx", texts: ["gdotchat://contact#..."], reason: "URI scheme format placeholder." },
  { file: "app/server-add.tsx", texts: ["https://chat.example.org"], reason: "URL format placeholder." },
  { file: "components/account/delete-account-modal.tsx", texts: ["@username"], reason: "Handle format placeholder." },
];

function isAllowedRawUi(item: VisibleText, allowlist: readonly RawUiAllowEntry[]): boolean {
  const norm = normalizeVisibleText(item.text);
  return allowlist.some(
    (e) => e.file === item.file && e.texts.some((t) => normalizeVisibleText(t) === norm),
  );
}

export function scanRawUiSource(
  file: string,
  source: string,
  allowlist: readonly RawUiAllowEntry[] = RAW_UI_ALLOWLIST,
): VisibleText[] {
  const violations: VisibleText[] = [];
  for (const item of extractVisibleText(file, source)) {
    if (!/[A-Za-z]{2,}/.test(item.text)) continue;
    if (isAllowedRawUi(item, allowlist)) continue;
    violations.push(item);
  }
  return violations;
}

export function scanRawUiRepository(root: string): { violations: VisibleText[]; scannedFiles: number } {
  const violations: VisibleText[] = [];
  let scannedFiles = 0;
  const walk = (dir: string): void => {
    const full = path.join(root, dir);
    if (!existsSync(full)) return;
    for (const entry of readdirSync(full, { withFileTypes: true })) {
      const rel = dir + "/" + entry.name;
      if (entry.isDirectory()) {
        if (!["node_modules", "__tests__", "__mocks__"].includes(entry.name)) walk(rel);
      } else if (/\.[cm]?[jt]sx?$/.test(entry.name) && !entry.name.endsWith(".d.ts") && !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(entry.name)) {
        scannedFiles++;
        violations.push(...scanRawUiSource(rel, readFileSync(path.join(root, rel), "utf8")));
      }
    }
  };
  walk("app");
  walk("components");
  return { violations, scannedFiles };
}

export function formatRawUiViolations(violations: readonly VisibleText[]): string[] {
  return violations.map((v) => v.file + ":" + String(v.line) + ' raw UI text "' + v.text + '" — move to locales/ and call t()');
}
