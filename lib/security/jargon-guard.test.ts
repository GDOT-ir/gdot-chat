/**
 * SEC-115: jargon in user-visible app/ and components/ text.
 * Synthetic fixtures live in an OS temporary directory, never in the repository.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  extractVisibleText,
  findJargon,
  formatJargonViolations,
  JARGON_ALLOWLIST,
  JARGON_TERMS,
  scanJargonRepository,
  scanJargonSource,
} from "@/lib/security/jargon-guard";

const REPO_ROOT = path.resolve(__dirname, "../..");
const tempDirs: string[] = [];

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "gdot-jargon-"));
  tempDirs.push(root);
  for (const [file, source] of Object.entries(files)) {
    const full = path.join(root, file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, source);
  }
  return root;
}

const localeSrc = (text: string): string => "export const M = { \"k\": " + JSON.stringify(text) + " } as const;";
const jsx = (text: string): string => "export const View = () => <Text>{" + JSON.stringify(text) + "}</Text>;";

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("SEC-115 plain-language UI guard", () => {
  it("finds no replaced jargon in the repository's user-visible app and component text", () => {
    const result = scanJargonRepository(REPO_ROOT);
    expect(result.scannedFiles).toBeGreaterThan(100);
    expect(formatJargonViolations(result.violations)).toEqual([]);
  });

  it("catches jargon in locale catalog files", () => {
    const root = fixture({ "locales/en/bad.ts": localeSrc("Enter your passphrase to unlock SQLCipher") });
    const result = scanJargonRepository(root);
    expect(result.violations.map((v) => v.term)).toEqual(expect.arrayContaining(["passphrase", "encrypted database"]));
  });

  it("fails for jargon in a non-allowed file fixture", () => {
    const name = "screen-" + Math.random().toString(36).slice(2, 8);
    const root = fixture({
      ["app/" + name + ".tsx"]: "export const Screen = () => <Text>Enter your passphrase</Text>;",
      ["components/" + name + ".tsx"]: 'export const Card = () => <Button label="Set duress PIN" />;',
    });
    const result = scanJargonRepository(root);
    expect(result.scannedFiles).toBe(2);
    expect(result.violations.map((v) => [v.file, v.line, v.term])).toEqual([
      ["app/" + name + ".tsx", 1, "passphrase"],
      ["components/" + name + ".tsx", 1, "duress"],
    ]);
    expect(formatJargonViolations(result.violations)[0]).toContain("use password");
  });

  it("catches jargon in JSX, alerts, labels, placeholders, accessibility text and local displayed values", () => {
    const source = [
      'const stored = "Sealed sender";',
      'function badge() { return "Key changed"; }',
      'export function Screen() {',
      '  Alert.alert("Mesh", "Invalid nonce", [{ text: "Retry X3DH" }]);',
      '  return <View>',
      '    <Text>{"Double "}<Text>ratchet</Text></Text>',
      '    <Text>Key {"transparency"}</Text>',
      '    <Input placeholder="Prekey" accessibilityLabel="Federation" accessibilityHint="Check the fingerprint" />',
      '    <Text>{stored}</Text>',
      '    <Text>{badge()}</Text>',
      '    <Text>{({ ...row }).state}</Text>',
      '  </View>;',
      '}',
      'const rows = [{ state: "KT witnesses" }];',
    ].join("\n");
    const terms = scanJargonSource("app/fixture.tsx", source).map((v) => v.term);
    expect(terms).toEqual(expect.arrayContaining([
      "mesh", "cryptographic internals", "key transparency", "federation", "fingerprint",
      "sealed sender", "identity changed", "witness",
    ]));
    expect(terms.filter((t) => t === "cryptographic internals")).toHaveLength(4);
  });

  it("ignores internal identifiers, imports, routes, test IDs, logs and test files", () => {
    const source = [
      'import { mesh } from "@/lib/mesh/sealed-sender";',
      '// passphrase duress',
      'const route = "/mesh-diagnostics";',
      'console.warn("Invalid nonce");',
      'export const Screen = () => <Button testID="passphrase" name="mesh" href={route} label="Nearby offline messaging" />;',
    ].join("\n");
    const root = fixture({
      "app/internal.tsx": source,
      "components/hidden.test.tsx": jsx("Passphrase"),
      "lib/internal.ts": 'export const label = { label: "Passphrase" };',
    });
    expect(scanJargonRepository(root).violations).toEqual([]);
  });

  it("keeps safety numbers, app PINs and biometric fingerprint wording", () => {
    const samples = [
      "Compare this safety number with your contact.",
      "Unlock with fingerprint",
      "Use fingerprint, or enter your app PIN.",
      "Turn on fingerprint unlock.",
      "Share your invite link.",
      "Enter your app PIN.",
      "Your security identity changed.",
      "Privacy policy",
    ];
    for (const sample of samples) expect(scanJargonSource("app/plain.tsx", jsx(sample))).toEqual([]);
    expect(scanJargonSource("app/plain.tsx", jsx("Compare the server's fingerprint")).map((v) => v.term)).toEqual(["fingerprint"]);
  });

  it("covers the replaced technical terms", () => {
    const samples = [
      "Sealed sender", "Identified delivery", "Delivery access key", "MIK", "Strict mode",
      "Key transparency", "Witness quorum", "Pinned certificate", "Server fingerprint",
      "Certificate authority", "Federated server", "Home server", "Other mesh phones",
      "BLE", "USK", "Rotate account key", "Encrypted database", "Secure hardware",
      "Backup shares", "Passphrase", "Duress PIN", "Prekey", "Ratchet", "X3DH", "Nonce",
    ];
    for (const sample of samples) {
      expect(findJargon({ file: "app/fixture.tsx", line: 1, text: sample }).length, sample).toBeGreaterThan(0);
    }
    expect(JARGON_TERMS.every((t) => !t.pattern.global)).toBe(true);
  });

  it("has only documented, unique by-design exceptions for existing files", () => {
    expect(new Set(JARGON_ALLOWLIST.map((e) => e.id)).size).toBe(JARGON_ALLOWLIST.length);
    expect(new Set(JARGON_ALLOWLIST.map((e) => e.file)).size).toBe(JARGON_ALLOWLIST.length);
    for (const entry of JARGON_ALLOWLIST) {
      expect(entry.reason, entry.id).toMatch(/^By design: .{10,}/);
      expect(existsSync(path.join(REPO_ROOT, entry.file)), entry.file).toBe(true);
      if (entry.texts === undefined) {
        expect(entry.file).toBe("components/settings/advanced-section.tsx");
      } else {
        expect(entry.texts.length, entry.id).toBeGreaterThan(0);
        const actual = extractVisibleText(entry.file, readFileSync(path.join(REPO_ROOT, entry.file), "utf8"));
        for (const text of entry.texts) {
          expect(actual.some((a) => a.text === text), entry.file + ": stale exception " + text).toBe(true);
          expect(findJargon({ file: entry.file, line: 1, text }).length, entry.file + ": unused exception " + text).toBeGreaterThan(0);
        }
      }
    }
  });

  it.each(JARGON_ALLOWLIST.map((entry) => [entry.id, entry] as const))(
    "%s permits only its intended text and still catches unrelated jargon",
    (_id, entry) => {
      const sample = entry.texts?.[0] ?? "Show the mesh transport";
      const wrap = entry.file.startsWith("locales/") ? localeSrc : jsx;
      expect(scanJargonSource(entry.file, wrap(sample))).toEqual([]);
      expect(scanJargonSource(entry.file, wrap(sample), []).length).toBeGreaterThan(0);
      expect(scanJargonSource("components/not-allowed.tsx", jsx(sample)).length).toBeGreaterThan(0);
      if (entry.texts !== undefined) {
        const changed = sample + " Enter your passphrase.";
        expect(scanJargonSource(entry.file, wrap(changed)).map((v) => v.term)).toContain("passphrase");
        expect(scanJargonSource(entry.file, wrap("Another prekey label")).map((v) => v.term)).toContain("cryptographic internals");
      }
    },
  );
});
