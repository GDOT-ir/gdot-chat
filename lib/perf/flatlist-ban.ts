/**
 * Performance regression guard (PERF-25): bans FlatList, SectionList, and VirtualizedList
 * from "react-native" in app/ and components/ in favor of FlashList v2.
 *
 * Parses TypeScript/TSX with the TypeScript compiler API so comments, strings, type-only
 * references, and non-react-native imports are never misreported. Detects named imports,
 * aliased imports, namespace member accesses (RN.FlatList), and JSX usages of imported aliases.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

export const BANNED_RN_LIST_COMPONENTS = new Set([
  "FlatList",
  "SectionList",
  "VirtualizedList",
]);

export interface BannedListUsage {
  file: string;
  line: number;
  column: number;
  component: string;
  kind: "import" | "jsx" | "member";
  detail: string;
}

const SKIP_DIRS = new Set(["node_modules", ".git", "android", "ios", "__tests__", "dist", "build"]);
const SOURCE_EXT_RE = /\.(?:[cm]?[jt]sx?)$/;
const TEST_FILE_RE = /\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/;

function walkFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (SOURCE_EXT_RE.test(entry.name) && !TEST_FILE_RE.test(entry.name)) out.push(full);
  }
  return out;
}

export function scanSourceForBannedLists(sourceText: string, file: string): BannedListUsage[] {
  const scriptKind = file.endsWith(".tsx") || file.endsWith(".jsx")
    ? ts.ScriptKind.TSX
    : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true, scriptKind);
  const usages: BannedListUsage[] = [];

  const namespaceAliases = new Set<string>();
  const importedAliasToOriginal = new Map<string, string>();

  const pos = (node: ts.Node) => {
    const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    return { line: line + 1, column: character + 1 };
  };

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    if (!ts.isStringLiteral(stmt.moduleSpecifier) || stmt.moduleSpecifier.text !== "react-native") {
      continue;
    }
    const clause = stmt.importClause;
    if (!clause || clause.isTypeOnly) continue;
    const bindings = clause.namedBindings;
    if (!bindings) continue;

    if (ts.isNamespaceImport(bindings)) {
      namespaceAliases.add(bindings.name.text);
      continue;
    }

    if (ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        if (el.isTypeOnly) continue;
        const original = el.propertyName ? el.propertyName.text : el.name.text;
        const local = el.name.text;
        if (BANNED_RN_LIST_COMPONENTS.has(original)) {
          const { line, column } = pos(el);
          importedAliasToOriginal.set(local, original);
          usages.push({
            file,
            line,
            column,
            component: original,
            kind: "import",
            detail: original === local ? original : `${original} as ${local}`,
          });
        }
      }
    }
  }

  function visit(node: ts.Node): void {
    // JSX opening/self-closing element: <FlatList ...> or <FL ...> or <RN.FlatList ...>
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName;
      if (ts.isIdentifier(tag) && importedAliasToOriginal.has(tag.text)) {
        const original = importedAliasToOriginal.get(tag.text)!;
        const { line, column } = pos(tag);
        usages.push({
          file,
          line,
          column,
          component: original,
          kind: "jsx",
          detail: `<${tag.text}>`,
        });
      } else if (
        ts.isPropertyAccessExpression(tag) &&
        ts.isIdentifier(tag.expression) &&
        namespaceAliases.has(tag.expression.text) &&
        BANNED_RN_LIST_COMPONENTS.has(tag.name.text)
      ) {
        const { line, column } = pos(tag);
        usages.push({
          file,
          line,
          column,
          component: tag.name.text,
          kind: "jsx",
          detail: `<${tag.expression.text}.${tag.name.text}>`,
        });
      }
    } else if (
      // Member access outside JSX, e.g., RN.FlatList or ReactNative.SectionList
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      namespaceAliases.has(node.expression.text) &&
      BANNED_RN_LIST_COMPONENTS.has(node.name.text) &&
      !(ts.isJsxOpeningElement(node.parent) || ts.isJsxSelfClosingElement(node.parent))
    ) {
      const { line, column } = pos(node);
      usages.push({
        file,
        line,
        column,
        component: node.name.text,
        kind: "member",
        detail: `${node.expression.text}.${node.name.text}`,
      });
    } else if (
      // CommonJS require("react-native").FlatList or const { FlatList } = require("react-native")
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "require" &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0]!) &&
      node.arguments[0]!.text === "react-native"
    ) {
      const parent = node.parent;
      if (ts.isPropertyAccessExpression(parent) && BANNED_RN_LIST_COMPONENTS.has(parent.name.text)) {
        const { line, column } = pos(parent);
        usages.push({
          file,
          line,
          column,
          component: parent.name.text,
          kind: "member",
          detail: `require("react-native").${parent.name.text}`,
        });
      } else if (ts.isVariableDeclaration(parent) && ts.isObjectBindingPattern(parent.name)) {
        for (const el of parent.name.elements) {
          const propName = el.propertyName && ts.isIdentifier(el.propertyName)
            ? el.propertyName.text
            : ts.isIdentifier(el.name) ? el.name.text : null;
          if (propName && BANNED_RN_LIST_COMPONENTS.has(propName)) {
            const local = ts.isIdentifier(el.name) ? el.name.text : propName;
            const { line, column } = pos(el);
            importedAliasToOriginal.set(local, propName);
            usages.push({
              file,
              line,
              column,
              component: propName,
              kind: "import",
              detail: `require: ${propName}`,
            });
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
  return usages;
}

export function scanRepoForBannedLists(
  repoRoot: string,
  scanDirs: readonly string[] = ["app", "components"],
): BannedListUsage[] {
  const results: BannedListUsage[] = [];
  for (const dir of scanDirs) {
    const absDir = path.join(repoRoot, dir);
    for (const file of walkFiles(absDir).sort()) {
      const rel = path.relative(repoRoot, file).replace(/\\/g, "/");
      const content = readFileSync(file, "utf8");
      results.push(...scanSourceForBannedLists(content, rel));
    }
  }
  return results;
}

/** Deduplicate by (file, component) so one screen using FlatList counts as one allow-list entry. */
export function groupUsagesByFileAndComponent(usages: readonly BannedListUsage[]): Map<string, BannedListUsage[]> {
  const map = new Map<string, BannedListUsage[]>();
  for (const u of usages) {
    const key = `${u.file}::${u.component}`;
    const list = map.get(key) ?? [];
    list.push(u);
    map.set(key, list);
  }
  return map;
}
