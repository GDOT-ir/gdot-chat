/**
 * Guard ensuring no new raw user-visible English strings are added in app/ or components/.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  formatRawUiViolations,
  scanRawUiRepository,
  scanRawUiSource,
} from "@/lib/security/raw-ui-string-guard";

const REPO_ROOT = path.resolve(__dirname, "../..");
const tempDirs: string[] = [];

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "gdot-raw-ui-"));
  tempDirs.push(root);
  for (const [file, source] of Object.entries(files)) {
    const full = path.join(root, file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, source);
  }
  return root;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("raw UI string guard", () => {
  it("finds no raw user-visible English literals in app/ or components/", () => {
    const result = scanRawUiRepository(REPO_ROOT);
    expect(result.scannedFiles).toBeGreaterThan(100);
    expect(formatRawUiViolations(result.violations)).toEqual([]);
  });

  it("catches raw JSX text, props, and Alert.alert literals in fixtures", () => {
    const root = fixture({
      "app/sample.tsx": 'export const S = () => <Text>Untranslated heading</Text>;',
      "components/sample.tsx": 'export const B = () => { Alert.alert("Oops", "Something broke"); return <Input placeholder="Type here" />; };',
    });
    const result = scanRawUiRepository(root);
    expect(result.violations.map((v) => v.text)).toEqual(
      expect.arrayContaining(["Untranslated heading", "Oops", "Something broke", "Type here"]),
    );
  });

  it("allows t() calls and non-UI identifiers", () => {
    const src = 'export const S = () => <Button testID="ok-btn" accessibilityRole="button" label={t("common.ok")} />;';
    expect(scanRawUiSource("app/clean.tsx", src)).toEqual([]);
  });
});
