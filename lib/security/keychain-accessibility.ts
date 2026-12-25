/**
 * SEC-34 regression guard: every expo-secure-store write (setItemAsync and synchronous setItem) must specify
 * keychainAccessible as WHEN_UNLOCKED_THIS_DEVICE_ONLY or WHEN_PASSCODE_SET_THIS_DEVICE_ONLY
 * (directly or via a resolved options constant, local or imported from another module in-repo).
 *
 * Uses the TypeScript compiler API so formatting, comments, multi-line calls, aliases, and
 * constant indirection are analyzed accurately without brittle regexes.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

export const SECURE_STORE_WRITE_APIS = new Set(["setItemAsync", "setItem"]);

export const ALLOWED_KEYCHAIN_ACCESSIBILITY = new Set([
  "WHEN_UNLOCKED_THIS_DEVICE_ONLY",
  "WHEN_PASSCODE_SET_THIS_DEVICE_ONLY",
]);

/**
 * SEC-44 Option 1: Non-secret auth identifier writes explicitly permitted to use
 * AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY so background sync and notifications work while locked
 * after first unlock. Tokens, keys, and secrets MUST stay WHEN_UNLOCKED_THIS_DEVICE_ONLY or stronger.
 */
export const ALLOWED_AFTER_FIRST_UNLOCK_IDS = new Set([
  "lib/session/auth-store.ts::AuthStore.setTokens::USER_ID_KEY#0",
  "lib/session/auth-store.ts::AuthStore.setTokens::DEVICE_ID_KEY#0",
  "lib/session/auth-store.ts::migrateAuthIdentifierAccessibility::key#0",
]);

export interface KeychainAllowlistEntry {
  trackerId: string;
  reason: string;
}

export interface KeychainCallFinding {
  id: string;
  file: string;
  enclosing: string;
  keyExpr: string;
  ordinal: number;
  line: number;
  ok: boolean;
  reason: string;
  accessibilityValue?: string;
}

export interface KeychainAuditResult {
  findings: KeychainCallFinding[];
  violations: KeychainCallFinding[];
  unexpectedViolations: KeychainCallFinding[];
  staleAllowlistIds: string[];
}

export interface VirtualSourceFile {
  file: string; // repo-relative POSIX path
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

export function collectKeychainSourceFiles(repoRoot: string): VirtualSourceFile[] {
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

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isAsExpression(cur) ||
    ts.isParenthesizedExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isTypeAssertionExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function normalizeSpecifier(fromFile: string, specifier: string, fileMap: Map<string, ts.SourceFile>): string | null {
  let base: string | null = null;
  if (specifier.startsWith("@/")) {
    base = specifier.slice(2);
  } else if (specifier.startsWith(".")) {
    base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier));
  } else {
    return null;
  }
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.jsx`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
  ];
  for (const c of candidates) {
    if (fileMap.has(c)) return c;
  }
  return null;
}

interface SecureStoreImports {
  namespaces: Set<string>;
  setItemNames: Set<string>;
  accessibilityAliases: Map<string, string>; // localName -> exported constant name
}

function parseSecureStoreImports(sf: ts.SourceFile): SecureStoreImports {
  const namespaces = new Set<string>();
  const setItemNames = new Set<string>();
  const accessibilityAliases = new Map<string, string>();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    if (!ts.isStringLiteral(stmt.moduleSpecifier) || stmt.moduleSpecifier.text !== "expo-secure-store") continue;
    const clause = stmt.importClause;
    if (!clause || clause.isTypeOnly) continue;
    if (clause.namedBindings) {
      if (ts.isNamespaceImport(clause.namedBindings)) {
        namespaces.add(clause.namedBindings.name.text);
      } else if (ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          if (el.isTypeOnly) continue;
          const exported = (el.propertyName ?? el.name).text;
          const local = el.name.text;
          if (SECURE_STORE_WRITE_APIS.has(exported)) setItemNames.add(local);
          accessibilityAliases.set(local, exported);
        }
      }
    }
  }
  return { namespaces, setItemNames, accessibilityAliases };
}

function parseLocalConsts(sf: ts.SourceFile): Map<string, ts.Expression> {
  const consts = new Map<string, ts.Expression>();
  function visit(node: ts.Node): void {
    if (ts.isVariableStatement(node)) {
      const isConst = (node.declarationList.flags & ts.NodeFlags.Const) !== 0;
      if (isConst) {
        for (const decl of node.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.initializer) {
            consts.set(decl.name.text, decl.initializer);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return consts;
}

function parseExportedConsts(sf: ts.SourceFile): Map<string, ts.Expression> {
  const consts = new Map<string, ts.Expression>();
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    const isExported = stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
    const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0;
    if (!isExported || !isConst) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.initializer) {
        consts.set(decl.name.text, decl.initializer);
      }
    }
  }
  return consts;
}

function resolveImportedBinding(
  sf: ts.SourceFile,
  localName: string,
  fromFile: string,
  fileMap: Map<string, ts.SourceFile>,
): { file: string; exportedName: string } | null {
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const clause = stmt.importClause;
    if (!clause || clause.isTypeOnly || !clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) continue;
    for (const el of clause.namedBindings.elements) {
      if (el.isTypeOnly) continue;
      if (el.name.text === localName) {
        const target = normalizeSpecifier(fromFile, stmt.moduleSpecifier.text, fileMap);
        if (!target) return null;
        return { file: target, exportedName: (el.propertyName ?? el.name).text };
      }
    }
  }
  return null;
}

function extractAccessibilityValue(
  expr: ts.Expression,
  sf: ts.SourceFile,
  file: string,
  fileMap: Map<string, ts.SourceFile>,
  importsByFile: Map<string, SecureStoreImports>,
  localConstsByFile: Map<string, Map<string, ts.Expression>>,
  exportedConstsByFile: Map<string, Map<string, ts.Expression>>,
  seen: Set<string>,
): { found: boolean; value?: string; error?: string } {
  const unwrapped = unwrapExpr(expr);
  if (ts.isPropertyAccessExpression(unwrapped) && ts.isIdentifier(unwrapped.expression)) {
    const imports = importsByFile.get(file);
    if (imports?.namespaces.has(unwrapped.expression.text)) {
      return { found: true, value: unwrapped.name.text };
    }
  }
  if (ts.isIdentifier(unwrapped)) {
    const imports = importsByFile.get(file);
    const aliasTarget = imports?.accessibilityAliases.get(unwrapped.text);
    if (aliasTarget) {
      return { found: true, value: aliasTarget };
    }
    const visitKey = `${file}#${unwrapped.text}`;
    if (seen.has(visitKey)) return { found: false, error: `cyclic constant ${unwrapped.text}` };
    seen.add(visitKey);
    const localInit = localConstsByFile.get(file)?.get(unwrapped.text);
    if (localInit) {
      return extractAccessibilityValue(localInit, sf, file, fileMap, importsByFile, localConstsByFile, exportedConstsByFile, seen);
    }
    const imported = resolveImportedBinding(sf, unwrapped.text, file, fileMap);
    if (imported) {
      const targetSf = fileMap.get(imported.file);
      const targetInit = exportedConstsByFile.get(imported.file)?.get(imported.exportedName);
      if (targetSf && targetInit) {
        return extractAccessibilityValue(targetInit, targetSf, imported.file, fileMap, importsByFile, localConstsByFile, exportedConstsByFile, seen);
      }
    }
    return { found: false, error: `unresolved keychainAccessible identifier '${unwrapped.text}'` };
  }
  return { found: false, error: `unsupported keychainAccessible expression '${unwrapped.getText(sf)}'` };
}

function inspectOptionsExpr(
  expr: ts.Expression,
  sf: ts.SourceFile,
  file: string,
  fileMap: Map<string, ts.SourceFile>,
  importsByFile: Map<string, SecureStoreImports>,
  localConstsByFile: Map<string, Map<string, ts.Expression>>,
  exportedConstsByFile: Map<string, Map<string, ts.Expression>>,
  seen: Set<string>,
): { ok: boolean; value?: string; reason: string } {
  const unwrapped = unwrapExpr(expr);
  if (ts.isObjectLiteralExpression(unwrapped)) {
    for (const prop of unwrapped.properties) {
      if (ts.isSpreadAssignment(prop)) {
        const res = inspectOptionsExpr(prop.expression, sf, file, fileMap, importsByFile, localConstsByFile, exportedConstsByFile, seen);
        if (res.ok) return res;
      } else if (ts.isPropertyAssignment(prop)) {
        const propName = ts.isIdentifier(prop.name)
          ? prop.name.text
          : ts.isStringLiteral(prop.name)
            ? prop.name.text
            : "";
        if (propName === "keychainAccessible") {
          const val = extractAccessibilityValue(prop.initializer, sf, file, fileMap, importsByFile, localConstsByFile, exportedConstsByFile, seen);
          if (!val.found || !val.value) {
            return { ok: false, reason: val.error ?? "could not resolve keychainAccessible value" };
          }
          if (ALLOWED_KEYCHAIN_ACCESSIBILITY.has(val.value)) {
            return { ok: true, value: val.value, reason: `ok (${val.value})` };
          }
          return {
            ok: false,
            value: val.value,
            reason: `keychainAccessible is '${val.value}', expected WHEN_UNLOCKED_THIS_DEVICE_ONLY or WHEN_PASSCODE_SET_THIS_DEVICE_ONLY`,
          };
        }
      }
    }
    return { ok: false, reason: "options object omits keychainAccessible" };
  }
  if (ts.isIdentifier(unwrapped)) {
    const visitKey = `${file}:opts:${unwrapped.text}`;
    if (seen.has(visitKey)) return { ok: false, reason: `cyclic options constant '${unwrapped.text}'` };
    seen.add(visitKey);
    const localInit = localConstsByFile.get(file)?.get(unwrapped.text);
    if (localInit) {
      return inspectOptionsExpr(localInit, sf, file, fileMap, importsByFile, localConstsByFile, exportedConstsByFile, seen);
    }
    const imported = resolveImportedBinding(sf, unwrapped.text, file, fileMap);
    if (imported) {
      const targetSf = fileMap.get(imported.file);
      const targetInit = exportedConstsByFile.get(imported.file)?.get(imported.exportedName);
      if (targetSf && targetInit) {
        return inspectOptionsExpr(targetInit, targetSf, imported.file, fileMap, importsByFile, localConstsByFile, exportedConstsByFile, seen);
      }
    }
    return { ok: false, reason: `unresolved options constant '${unwrapped.text}'` };
  }
  return { ok: false, reason: `unresolvable options expression '${unwrapped.getText(sf)}'` };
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
        (ts.isArrowFunction(cur.initializer) || ts.isFunctionExpression(cur.initializer) || ts.isObjectLiteralExpression(cur.initializer))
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

function isSetItemCall(node: ts.CallExpression, imports: SecureStoreImports): boolean {
  const callee = node.expression;
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
    return imports.namespaces.has(callee.expression.text) && SECURE_STORE_WRITE_APIS.has(callee.name.text);
  }
  if (ts.isIdentifier(callee)) {
    return imports.setItemNames.has(callee.text);
  }
  return false;
}

export function auditKeychainAccessibility(
  files: VirtualSourceFile[],
  allowlist: Readonly<Record<string, KeychainAllowlistEntry>>,
): KeychainAuditResult {
  const fileMap = new Map<string, ts.SourceFile>();
  const importsByFile = new Map<string, SecureStoreImports>();
  const localConstsByFile = new Map<string, Map<string, ts.Expression>>();
  const exportedConstsByFile = new Map<string, Map<string, ts.Expression>>();

  for (const f of files) {
    const sf = ts.createSourceFile(f.file, f.content, ts.ScriptTarget.Latest, true, scriptKindFor(f.file));
    fileMap.set(f.file, sf);
    importsByFile.set(f.file, parseSecureStoreImports(sf));
    localConstsByFile.set(f.file, parseLocalConsts(sf));
    exportedConstsByFile.set(f.file, parseExportedConsts(sf));
  }

  const findings: KeychainCallFinding[] = [];
  for (const f of files) {
    const imports = importsByFile.get(f.file)!;
    if (imports.namespaces.size === 0 && imports.setItemNames.size === 0) continue;
    const sf = fileMap.get(f.file)!;
    const ordinalCounter = new Map<string, number>();

    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && isSetItemCall(node, imports)) {
        const enclosing = enclosingName(node);
        const keyExpr = node.arguments[0] ? node.arguments[0].getText(sf).replace(/\s+/g, " ").trim() : "<missing>";
        const baseId = `${f.file}::${enclosing}::${keyExpr}`;
        const ordinal = ordinalCounter.get(baseId) ?? 0;
        ordinalCounter.set(baseId, ordinal + 1);
        const id = `${baseId}#${ordinal}`;
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

        const optionsArg = node.arguments[2];
        const rawCheck = optionsArg
          ? inspectOptionsExpr(optionsArg, sf, f.file, fileMap, importsByFile, localConstsByFile, exportedConstsByFile, new Set())
          : { ok: false, reason: "missing options argument (defaults to iCloud-synchronizable / backup-eligible)" };
        const check =
          !rawCheck.ok &&
          rawCheck.value === "AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY" &&
          ALLOWED_AFTER_FIRST_UNLOCK_IDS.has(id)
            ? { ok: true, value: rawCheck.value, reason: "ok (AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY non-secret identifier)" }
            : rawCheck;

        findings.push({
          id,
          file: f.file,
          enclosing,
          keyExpr,
          ordinal,
          line,
          ok: check.ok,
          reason: check.reason,
          accessibilityValue: check.value,
        });
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  const violations = findings.filter((f) => !f.ok);
  const violationIds = new Set(violations.map((v) => v.id));
  const unexpectedViolations = violations.filter((v) => !(v.id in allowlist));
  const staleAllowlistIds = Object.keys(allowlist).filter((id) => !violationIds.has(id)).sort();

  return { findings, violations, unexpectedViolations, staleAllowlistIds };
}
