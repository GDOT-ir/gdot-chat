#!/usr/bin/env node
/**
 * Validates ONE locale source directory under locales/sources/<lang>/ (or locales/fa/ for fa).
 * Supports any number of .json part files (each <= 800 lines) and per-locale CLDR plural categories.
 * Usage: node scripts/validate-locale.mjs <localeCode>
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const code = process.argv[2];
if (!code) {
  console.error("Usage: node scripts/validate-locale.mjs <localeCode>");
  process.exit(2);
}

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
const reqCats = requiredPluralCategories(code);
const allowedExtraPluralKeys = new Set();
for (const stem of pluralStems) {
  for (const cat of reqCats) {
    if (cat !== "one" && cat !== "other") {
      allowedExtraPluralKeys.add(stem + "." + cat);
    }
  }
}

const errors = [];
let catalog = {};

if (code === "fa") {
  catalog = loadTsLocaleDir(path.join(REPO_ROOT, "locales/fa"));
} else {
  const dir = path.join(REPO_ROOT, "locales/sources", code);
  if (!fs.existsSync(dir)) {
    console.error(`Locale source directory not found: locales/sources/${code}`);
    process.exit(1);
  }
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  if (files.length === 0) {
    errors.push(`No .json files found in locales/sources/${code}`);
  }
  for (const f of files) {
    const full = path.join(dir, f);
    const raw = fs.readFileSync(full, "utf8");
    const lineCount = raw.split("\n").length;
    if (lineCount > 800) {
      errors.push(`locales/sources/${code}/${f} has ${lineCount} lines (max 800)`);
    }
    try {
      const parsed = JSON.parse(raw);
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v !== "string") errors.push(`${f}: key "${k}" value must be a string`);
        else if (k in catalog) errors.push(`${f}: duplicate key "${k}"`);
        else catalog[k] = v;
      }
    } catch (e) {
      errors.push(`${f}: invalid JSON — ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

const missing = enKeys.filter((k) => typeof catalog[k] !== "string" || !catalog[k].trim());
const missingPlurals = [...allowedExtraPluralKeys].filter((k) => typeof catalog[k] !== "string" || !catalog[k].trim());
const extra = Object.keys(catalog).filter((k) => !(k in enMap) && !allowedExtraPluralKeys.has(k));

if (missing.length) errors.push(`Missing/empty ${missing.length} keys (first 5: ${missing.slice(0, 5).join(", ")})`);
if (missingPlurals.length) errors.push(`Missing/empty ${missingPlurals.length} CLDR plural keys (first 5: ${missingPlurals.slice(0, 5).join(", ")})`);
if (extra.length) errors.push(`Extra ${extra.length} unknown keys (first 5: ${extra.slice(0, 5).join(", ")})`);

// Validate placeholders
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
      errors.push(`Placeholder mismatch on "${k}": expected non-count {${otherNoCount}}, got {${locNoCount}}`);
    }
    if ((cat === "few" || cat === "many" || cat === "other") && otherP.has("count") && !locP.has("count")) {
      errors.push(`Placeholder mismatch on "${k}": expected {count}`);
    }
    if (!otherP.has("count") && locP.has("count")) {
      errors.push(`Placeholder mismatch on "${k}": unexpected {count}`);
    }
    continue;
  }
  if (!(k in enMap)) continue;
  const enP = placeholders(enMap[k]);
  const locP = placeholders(catalog[k]);
  if (enP !== locP) {
    errors.push(`Placeholder mismatch on "${k}": expected {${enP}}, got {${locP}}`);
  }
}

if (errors.length > 0) {
  console.error(`FAIL [${code}]: ${errors.length} issue(s):\n- ` + errors.slice(0, 30).join("\n- "));
  process.exit(1);
}

console.log(`PASS [${code}]: ${enKeys.length} base keys + ${allowedExtraPluralKeys.size} CLDR plural keys validated (0 missing, 0 extra, 0 placeholder mismatches).`);
