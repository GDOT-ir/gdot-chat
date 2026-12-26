/**
 * SEC-32 regression guard: forbids storing sensitive keys/data in AsyncStorage and requires an
 * explicit classification allow-list for every AsyncStorage write in the codebase so any new key
 * triggers deliberate review.
 *
 * Uses the TypeScript compiler API to find:
 *   1. AsyncStorage.setItem(key, ...)
 *   2. AsyncStorage.multiSet([[key, val], ...])
 *   3. createJSONStorage(() => AsyncStorage) Zustand persist configs (name: key)
 *   4. Indirect <adapter>.setItem(key, ...) inside modules that default the adapter to AsyncStorage
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

export const SENSITIVE_PATTERN =
  /(key|secret|token|pin|passphrase|seed|private|sealed|delivery|session|identity|kek|auth|credential|password|cert|signing)/i;

export type AsyncStorageClassification =
  | "non-sensitive"
  | "encrypted-envelope"
  | "sensitive-violation";

export interface AsyncStorageAllowlistEntry {
  classification: AsyncStorageClassification;
  trackerId?: string;
  reason: string;
}

export interface AsyncStorageWriteFinding {
  id: string;
  file: string;
  kind: "setItem" | "multiSet" | "zustand-persist";
  symbol: string;
  key: string;
  line: number;
  matchesSensitivePattern: boolean;
  sensitiveMatches: string[];
}

export interface AsyncStorageAuditResult {
  findings: AsyncStorageWriteFinding[];
  unlistedFindings: AsyncStorageWriteFinding[];
  misclassifiedFindings: { finding: AsyncStorageWriteFinding; reason: string }[];
  staleAllowlistIds: string[];
}

export interface VirtualSourceFile {
  file: string;
  content: string;
}

const SCAN_ROOTS = ["lib", "app", "components", "stores", "providers"];
const SKIP_DIRS = new Set(["node_modules", "build", "dist", "android", "ios", ".gradle", ".expo", "coverage"]);
const SOURCE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mts", ".cts"]);

function isExcludedRelPath(rel: string): boolean {
  if (rel.includes(".test.") || rel.includes(".spec.")) return true;
  if (rel.startsWith("lib/test/")) return true;
  if (rel.startsWith("lib/security/")) return true;
  return false;
}

function walkSourceFiles(dir: string, repoRoot: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkSourceFiles(full, repoRoot, out);
    } else if (entry.isFile() && SOURCE_EXTS.has(path.extname(entry.name))) {
      const rel = path.relative(repoRoot, full).replace(/\\/g, "/");
      if (!isExcludedRelPath(rel)) out.push(rel);
    }
  }
}

export function collectAsyncStorageSourceFiles(repoRoot: string): VirtualSourceFile[] {
  const relPaths: string[] = [];
  for (const root of SCAN_ROOTS) {
    walkSourceFiles(path.join(repoRoot, root), repoRoot, relPaths);
  }
  const modulesDir = path.join(repoRoot, "modules");
  if (existsSync(modulesDir)) {
    for (const entry of readdirSync(modulesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        walkSourceFiles(path.join(modulesDir, entry.name, "src"), repoRoot, relPaths);
      }
    }
  }
  relPaths.sort();
  return relPaths.map((file) => ({
    file,
    content: readFileSync(path.join(repoRoot, file), "utf8"),
  }));
}

function scriptKindFor(file: string): ts.ScriptKind {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (file.endsWith(".js")) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function findSensitiveTerms(text: string): string[] {
  const re = new RegExp(SENSITIVE_PATTERN.source, "gi");
  const hits = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    hits.add(m[1].toLowerCase());
  }
  return [...hits].sort();
}

function parseAsyncStorageImports(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    if (!ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    if (stmt.moduleSpecifier.text === "@/lib/storage/profile-prefs-storage") {
      const c = stmt.importClause;
      if (c && !c.isTypeOnly && c.namedBindings && ts.isNamedImports(c.namedBindings)) {
        for (const el of c.namedBindings.elements) {
          if (!el.isTypeOnly && (el.propertyName ?? el.name).text === "profilePrefsStorage") {
            names.add(el.name.text);
          }
        }
      }
      continue;
    }
    if (stmt.moduleSpecifier.text !== "@react-native-async-storage/async-storage") continue;
    const clause = stmt.importClause;
    if (!clause || clause.isTypeOnly) continue;
    if (clause.name) names.add(clause.name.text);
    if (clause.namedBindings) {
      if (ts.isNamespaceImport(clause.namedBindings)) {
        names.add(clause.namedBindings.name.text);
      } else if (ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          if (!el.isTypeOnly && (el.propertyName ?? el.name).text === "default") {
            names.add(el.name.text);
          }
        }
      }
    }
  }
  return names;
}

function collectDefaultedAdapters(sf: ts.SourceFile, asyncStorageNames: Set<string>): Set<string> {
  const adapters = new Set<string>(asyncStorageNames);
  const referencesAsyncStorage = (node: ts.Node | undefined): boolean => {
    if (!node) return false;
    if (ts.isIdentifier(node) && asyncStorageNames.has(node.text)) return true;
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
      return referencesAsyncStorage(node.right) || referencesAsyncStorage(node.left);
    }
    return false;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isParameter(node) && ts.isIdentifier(node.name) && referencesAsyncStorage(node.initializer)) {
      adapters.add(node.name.text);
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && referencesAsyncStorage(node.initializer)) {
      adapters.add(node.name.text);
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) &&
      node.left.expression.kind === ts.SyntaxKind.ThisKeyword &&
      referencesAsyncStorage(node.right)
    ) {
      adapters.add(`this.${node.left.name.text}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return adapters;
}

function collectConstExpressions(sf: ts.SourceFile): Map<string, ts.Expression> {
  const map = new Map<string, ts.Expression>();
  const visit = (node: ts.Node): void => {
    if (ts.isVariableStatement(node) && (node.declarationList.flags & ts.NodeFlags.Const) !== 0) {
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) {
          map.set(decl.name.text, decl.initializer);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return map;
}

function resolveKeyLabel(
  expr: ts.Expression,
  sf: ts.SourceFile,
  consts: Map<string, ts.Expression>,
  seen: Set<string> = new Set(),
): string {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return expr.text;
  }
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = resolveKeyLabel(expr.left, sf, consts, seen);
    const right = resolveKeyLabel(expr.right, sf, consts, seen);
    return `${left}+${right}`;
  }
  if (ts.isIdentifier(expr)) {
    if (!seen.has(expr.text) && consts.has(expr.text)) {
      seen.add(expr.text);
      return resolveKeyLabel(consts.get(expr.text)!, sf, consts, seen);
    }
    return expr.text;
  }
  return expr.getText(sf).replace(/\s+/g, " ").trim();
}

function enclosingName(node: ts.Node): string {
  const parts: string[] = [];
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isMethodDeclaration(cur) && cur.name) {
      parts.unshift(cur.name.getText());
    } else if (ts.isFunctionDeclaration(cur) && cur.name) {
      parts.unshift(cur.name.text);
    } else if (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name)) {
      if (
        cur.initializer &&
        (ts.isArrowFunction(cur.initializer) || ts.isFunctionExpression(cur.initializer) || ts.isCallExpression(cur.initializer))
      ) {
        parts.unshift(cur.name.text);
      }
    } else if (ts.isPropertyAssignment(cur) && ts.isIdentifier(cur.name)) {
      if (cur.initializer && (ts.isArrowFunction(cur.initializer) || ts.isFunctionExpression(cur.initializer))) {
        parts.unshift(cur.name.text);
      }
    } else if (ts.isClassDeclaration(cur) && cur.name) {
      parts.unshift(cur.name.text);
    }
    cur = cur.parent;
  }
  return parts.length > 0 ? parts.join(".") : "<module>";
}

function isCreateJsonStorageWithAsyncStorage(node: ts.CallExpression, asyncStorageNames: Set<string>): boolean {
  if (!ts.isIdentifier(node.expression) || node.expression.text !== "createJSONStorage") return false;
  const arg = node.arguments[0];
  if (!arg) return false;
  if (ts.isIdentifier(arg)) return asyncStorageNames.has(arg.text);
  if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) {
    const body = arg.body;
    if (ts.isIdentifier(body)) return asyncStorageNames.has(body.text);
  }
  return false;
}

export function auditAsyncStorage(
  files: VirtualSourceFile[],
  allowlist: Readonly<Record<string, AsyncStorageAllowlistEntry>>,
): AsyncStorageAuditResult {
  const findings: AsyncStorageWriteFinding[] = [];

  for (const f of files) {
    const sf = ts.createSourceFile(f.file, f.content, ts.ScriptTarget.Latest, true, scriptKindFor(f.file));
    const asyncStorageNames = parseAsyncStorageImports(sf);
    if (asyncStorageNames.size === 0) continue;

    const adapters = collectDefaultedAdapters(sf, asyncStorageNames);
    const consts = collectConstExpressions(sf);

    const record = (
      node: ts.Node,
      kind: AsyncStorageWriteFinding["kind"],
      symbol: string,
      key: string,
    ) => {
      const id = `${f.file}::${symbol}::${kind}::${key}`;
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      const sensitiveMatches = findSensitiveTerms(`${f.file} ${symbol} ${key}`);
      findings.push({
        id,
        file: f.file,
        kind,
        symbol,
        key,
        line,
        matchesSensitivePattern: sensitiveMatches.length > 0,
        sensitiveMatches,
      });
    };

    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const objText = node.expression.expression.getText(sf).trim();
        const method = node.expression.name.text;
        if (adapters.has(objText) && method === "setItem") {
          const key = node.arguments[0] ? resolveKeyLabel(node.arguments[0], sf, consts) : "<missing>";
          record(node, "setItem", enclosingName(node), key);
        } else if (asyncStorageNames.has(objText) && method === "multiSet") {
          const arg = node.arguments[0];
          if (arg && ts.isArrayLiteralExpression(arg) && arg.elements.length > 0) {
            for (const el of arg.elements) {
              if (ts.isArrayLiteralExpression(el) && el.elements[0]) {
                record(node, "multiSet", enclosingName(node), resolveKeyLabel(el.elements[0], sf, consts));
              } else {
                record(node, "multiSet", enclosingName(node), el.getText(sf).trim());
              }
            }
          } else {
            record(node, "multiSet", enclosingName(node), arg ? arg.getText(sf).trim() : "<dynamic>");
          }
        }
      } else if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === "storage") {
        if (ts.isCallExpression(node.initializer) && isCreateJsonStorageWithAsyncStorage(node.initializer, asyncStorageNames)) {
          const parentObj = node.parent;
          let key = "<missing-name>";
          if (ts.isObjectLiteralExpression(parentObj)) {
            for (const prop of parentObj.properties) {
              if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === "name") {
                key = resolveKeyLabel(prop.initializer, sf, consts);
                break;
              }
            }
          }
          record(node, "zustand-persist", enclosingName(node), key);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  const findingIds = new Set(findings.map((f) => f.id));
  const unlistedFindings = findings.filter((f) => !(f.id in allowlist));
  const misclassifiedFindings: { finding: AsyncStorageWriteFinding; reason: string }[] = [];

  for (const f of findings) {
    const entry = allowlist[f.id];
    if (!entry) continue;
    if (entry.classification === "sensitive-violation" && (!entry.trackerId || !entry.trackerId.trim())) {
      misclassifiedFindings.push({
        finding: f,
        reason: "sensitive-violation entry must specify a trackerId",
      });
    }
    if (!entry.reason.trim()) {
      misclassifiedFindings.push({
        finding: f,
        reason: "allow-list entry must include a non-empty reason",
      });
    }
  }

  const staleAllowlistIds = Object.keys(allowlist).filter((id) => !findingIds.has(id)).sort();

  return { findings, unlistedFindings, misclassifiedFindings, staleAllowlistIds };
}
