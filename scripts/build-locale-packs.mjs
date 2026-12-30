#!/usr/bin/env node
/**
 * Builds deterministic gzipped values-only locale packs in assets/locales/<lang>.json.gz
 * and generates lib/i18n/pack-manifest.ts with SHA-256 integrity hashes and lazy asset requires.
 *
 * Sources:
 * - locales/en/*.ts  (canonical key list + English fallback)
 * - locales/fa/*.ts  (Persian catalog)
 * - locales/sources/<lang>/*.json  (any number of .json part files, each <= 800 lines)
 *
 * Supports per-locale CLDR plural categories (zero/one/two/few/many/other):
 * - Locales with no extra plural keys emit a JSON array of values aligned with sorted EN keys.
 * - Locales with extra plural keys emit { "v": values, "x": { "<stem>.<cat>": "..." } }.
 *
 * Usage:
 *   node scripts/build-locale-packs.mjs          # generate packs + manifest
 *   node scripts/build-locale-packs.mjs --check  # verify committed packs + manifest match sources
 */
import { Buffer } from "node:buffer";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import ts from "typescript";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const CHECK_ONLY = process.argv.includes("--check");

const NO_PLURAL_LOCALES = new Set([
  "az-Latn", "az-Arab", "bo", "id", "ja", "jv", "km", "ko", "lo", "ms", "my",
  "th", "tk", "tr", "ug", "uz", "vi", "yo", "zh-Hans", "zh-Hant", "kk", "ky", "mn",
]);

function requiredPluralCategories(locale) {
  if (NO_PLURAL_LOCALES.has(locale)) return ["other"];
  if (locale === "ar") return ["zero", "one", "two", "few", "many", "other"];
  if (locale === "ru" || locale === "uk" || locale === "be" || locale === "pl") {
    return ["one", "few", "many", "other"];
  }
  if (locale === "cs" || locale === "ro") return ["one", "few", "other"];
  if (locale === "he") return ["one", "two", "other"];
  return ["one", "other"];
}

function loadTsLocaleDir(dir) {
  const map = {};
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".ts")).sort();
  const rootFile = dir + ".ts";
  let orderedFiles = files;
  if (fs.existsSync(rootFile)) {
    const root = ts.createSourceFile(rootFile, fs.readFileSync(rootFile, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const imports = new Map();
    const spread = [];
    for (const statement of root.statements) {
      if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
        const name = statement.importClause?.namedBindings;
        if (name && ts.isNamedImports(name)) {
          for (const element of name.elements) {
            imports.set(element.name.text, path.basename(statement.moduleSpecifier.text) + ".ts");
          }
        }
      }
    }
    const visitRoot = (n) => {
      if (ts.isSpreadAssignment(n) && ts.isIdentifier(n.expression) && imports.has(n.expression.text)) {
        spread.push(imports.get(n.expression.text));
      }
      ts.forEachChild(n, visitRoot);
    };
    visitRoot(root);
    // Match the runtime catalog: later spreads override duplicate keys.
    orderedFiles = [...new Set([...spread.filter((f) => files.includes(f)), ...files])];
  }
  for (const f of orderedFiles) {
    const sf = ts.createSourceFile(f, fs.readFileSync(path.join(dir, f), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const visit = (n) => {
      if (ts.isPropertyAssignment(n) && ts.isStringLiteral(n.name) && ts.isStringLiteral(n.initializer)) {
        map[n.name.text] = n.initializer.text;
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return map;
}

function loadJsonSourceDir(dir) {
  const map = {};
  for (const f of fs.readdirSync(dir).sort()) {
    if (!f.endsWith(".json")) continue;
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") map[k] = v;
    }
  }
  return map;
}

function deterministicGzip(buf) {
  const gz = zlib.gzipSync(buf, { level: 9 });
  gz[4] = 0; gz[5] = 0; gz[6] = 0; gz[7] = 0; gz[9] = 3;
  return gz;
}

function placeholderSet(str) {
  return new Set([...str.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]));
}

function placeholders(str) {
  return [...placeholderSet(str)].sort().join(",");
}

const enMap = loadTsLocaleDir(path.join(REPO_ROOT, "locales/en"));
const enKeys = Object.keys(enMap).sort();
const pluralStems = new Set(
  enKeys.filter((k) => k.endsWith(".one") && (k.slice(0, -4) + ".other") in enMap).map((k) => k.slice(0, -4))
);

const locales = new Map();
locales.set("fa", loadTsLocaleDir(path.join(REPO_ROOT, "locales/fa")));

const sourcesDir = path.join(REPO_ROOT, "locales/sources");
if (fs.existsSync(sourcesDir)) {
  for (const entry of fs.readdirSync(sourcesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory() && !entry.name.startsWith("_")) {
      locales.set(entry.name, loadJsonSourceDir(path.join(sourcesDir, entry.name)));
    }
  }
}

const packsDir = path.join(REPO_ROOT, "assets/locales");
if (!CHECK_ONLY) fs.mkdirSync(packsDir, { recursive: true });

const hashes = {};
const errors = [];
let totalPackBytes = 0;

for (const [code, catalog] of [...locales.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
  const reqCats = requiredPluralCategories(code);
  const allowedExtra = new Set();
  for (const stem of pluralStems) {
    for (const cat of reqCats) {
      if (cat !== "one" && cat !== "other") allowedExtra.add(stem + "." + cat);
    }
  }

  const missing = enKeys.filter((k) => typeof catalog[k] !== "string" || !catalog[k].trim());
  const missingPlurals = [...allowedExtra].filter((k) => typeof catalog[k] !== "string" || !catalog[k].trim());
  const extra = Object.keys(catalog).filter((k) => !(k in enMap) && !allowedExtra.has(k));
  if (missing.length) errors.push(`${code}: missing ${missing.length} keys (e.g. ${missing.slice(0, 3).join(", ")})`);
  if (missingPlurals.length) errors.push(`${code}: missing ${missingPlurals.length} CLDR plural keys (e.g. ${missingPlurals.slice(0, 3).join(", ")})`);
  if (extra.length) errors.push(`${code}: ${extra.length} extra keys (e.g. ${extra.slice(0, 3).join(", ")})`);

  for (const k of Object.keys(catalog)) {
    if (typeof catalog[k] !== "string") continue;
    const dotIdx = k.lastIndexOf(".");
    const stem = dotIdx > 0 ? k.slice(0, dotIdx) : "";
    const cat = dotIdx > 0 ? k.slice(dotIdx + 1) : "";
    if (pluralStems.has(stem) && ["zero", "one", "two", "few", "many", "other"].includes(cat)) {
      const otherP = placeholderSet(enMap[stem + ".other"]);
      const locP = placeholderSet(catalog[k]);
      const otherNoCount = [...otherP].filter((p) => p !== "count").sort().join(",");
      const locNoCount = [...locP].filter((p) => p !== "count").sort().join(",");
      if (otherNoCount !== locNoCount) {
        errors.push(`${code}.${k}: placeholder mismatch (non-count ${otherNoCount} vs ${locNoCount})`);
      }
      if ((cat === "few" || cat === "many" || cat === "other") && otherP.has("count") && !locP.has("count")) {
        errors.push(`${code}.${k}: missing {count}`);
      }
      continue;
    }
    if (!(k in enMap)) continue;
    if (placeholders(enMap[k]) !== placeholders(catalog[k])) {
      errors.push(`${code}.${k}: placeholder mismatch (en: ${placeholders(enMap[k])} vs ${code}: ${placeholders(catalog[k])})`);
    }
  }

  const values = enKeys.map((k) => catalog[k] ?? enMap[k]);
  const extraPlurals = {};
  for (const k of [...allowedExtra].sort()) {
    if (typeof catalog[k] === "string") extraPlurals[k] = catalog[k];
  }
  const payload = Object.keys(extraPlurals).length > 0 ? { v: values, x: extraPlurals } : values;
  const gz = deterministicGzip(Buffer.from(JSON.stringify(payload), "utf8"));
  const hash = crypto.createHash("sha256").update(gz).digest("hex");
  hashes[code] = hash;
  totalPackBytes += gz.length;

  const packPath = path.join(packsDir, `${code}.json.gz`);
  if (CHECK_ONLY) {
    if (!fs.existsSync(packPath)) {
      errors.push(`Missing committed pack: assets/locales/${code}.json.gz`);
    } else {
      const existing = fs.readFileSync(packPath);
      if (!existing.equals(gz)) {
        errors.push(`Stale pack: assets/locales/${code}.json.gz does not match source`);
      }
    }
  } else {
    fs.writeFileSync(packPath, gz);
  }
}

const sortedCodes = Object.keys(hashes).sort();
const manifestLines = [
  "/* eslint-disable @typescript-eslint/no-require-imports */",
  "// AUTO-GENERATED by scripts/build-locale-packs.mjs — do not edit manually.",
  'import type { PackLocale } from "./locales-meta";',
  "",
  "export const PACK_LOCALE_HASHES: Partial<Record<PackLocale, string>> = {",
  ...sortedCodes.map((c) => `  ${JSON.stringify(c)}: ${JSON.stringify(hashes[c])},`),
  "};",
  "",
  "export const PACK_LOCALE_ASSETS: Partial<Record<PackLocale, () => number>> = {",
  ...sortedCodes.map((c) => `  ${JSON.stringify(c)}: () => require("@/assets/locales/${c}.json.gz"),`),
  "};",
  "",
];
const manifestContent = manifestLines.join("\n");
const manifestPath = path.join(REPO_ROOT, "lib/i18n/pack-manifest.ts");

if (CHECK_ONLY) {
  if (!fs.existsSync(manifestPath)) {
    errors.push("Missing lib/i18n/pack-manifest.ts");
  } else if (fs.readFileSync(manifestPath, "utf8") !== manifestContent) {
    errors.push("Stale lib/i18n/pack-manifest.ts — re-run node scripts/build-locale-packs.mjs");
  }
  if (errors.length > 0) {
    console.error("Locale pack check FAILED:\n" + errors.join("\n"));
    process.exit(1);
  }
  console.log(`Locale pack check PASSED: ${sortedCodes.length} packs, ${totalPackBytes.toLocaleString()} B total.`);
} else {
  if (errors.length > 0) {
    console.error("Locale pack validation errors:\n" + errors.join("\n"));
    process.exit(1);
  }
  fs.writeFileSync(manifestPath, manifestContent);
  console.log(`Built ${sortedCodes.length} locale packs (${totalPackBytes.toLocaleString()} B total) -> assets/locales/ + lib/i18n/pack-manifest.ts`);
}
