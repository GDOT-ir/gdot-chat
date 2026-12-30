/**
 * Guard (live-test bug #10, commit be469b5): Expo SDK 58 `File`, `Directory` and `FileHandle`
 * values must keep their real types. Casting them with `as unknown as <hand-written type>` or
 * `as never` hid that `FileHandle.readBytes`/`writeBytes` and `File.write` are asynchronous, so
 * missing `await`s compiled cleanly and files were closed or shared before the I/O finished.
 * No exception list: production code uses the real Expo types.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

export type ExpoFsCastViolation = {
  file: string;
  line: number;
  expoType: string;
  cast: string;
};

const EXPO_FS_TYPES = new Set(["File", "Directory", "FileHandle"]);
const SCAN_ROOTS = ["lib", "app", "components", "hooks", "stores", "modules"];

function isTestOrFixture(rel: string): boolean {
  return (
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(rel) ||
    rel.startsWith("lib/test/") ||
    rel.includes("/__tests__/") ||
    rel.includes("/__mocks__/") ||
    rel.includes("/node_modules/")
  );
}

function collectSources(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules") continue;
      const full = path.join(dir, entry);
      const rel = path.relative(root, full).replace(/\\/g, "/");
      if (statSync(full).isDirectory()) {
        if (!isTestOrFixture(rel + "/")) walk(full);
        continue;
      }
      if (/\.[cm]?tsx?$/.test(entry) && !entry.endsWith(".d.ts") && !isTestOrFixture(rel)) out.push(full);
    }
  };
  for (const r of SCAN_ROOTS) walk(path.join(root, r));
  return out;
}

function unwrap(expr: ts.Expression): ts.Expression {
  let e = expr;
  while (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isSatisfiesExpression(e)) {
    e = e.expression;
  }
  return e;
}

function isUnknownKeyword(node: ts.TypeNode): boolean {
  return node.kind === ts.SyntaxKind.UnknownKeyword;
}

function isNeverKeyword(node: ts.TypeNode): boolean {
  return node.kind === ts.SyntaxKind.NeverKeyword;
}

/** Names of expo-file-system File / Directory / FileHandle types contained in a type. */
function expoFsTypeNames(checker: ts.TypeChecker, type: ts.Type): string[] {
  const names = new Set<string>();
  const visit = (t: ts.Type) => {
    if (t.isUnionOrIntersection()) {
      for (const part of t.types) visit(part);
      return;
    }
    for (const sym of [t.getSymbol(), t.aliasSymbol]) {
      if (!sym || !EXPO_FS_TYPES.has(sym.getName())) continue;
      const fromExpo = (sym.getDeclarations() ?? []).some((d) =>
        d.getSourceFile().fileName.replace(/\\/g, "/").includes("/expo-file-system/"),
      );
      if (fromExpo) names.add(sym.getName());
    }
  };
  visit(checker.getNonNullableType(type));
  return [...names];
}

/**
 * Scans production TypeScript under `root` and returns every Expo File/Directory/FileHandle value
 * that is cast through `unknown` (e.g. `as unknown as T`) or to `never`.
 */
export function findExpoFileSystemCasts(root: string): { violations: ExpoFsCastViolation[]; scannedFiles: number } {
  const configPath = ts.findConfigFile(root, ts.sys.fileExists, "tsconfig.json");
  const parsed = configPath
    ? ts.getParsedCommandLineOfConfigFile(configPath, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} })
    : undefined;
  const options: ts.CompilerOptions = {
    ...(parsed?.options ?? { strict: true, moduleResolution: ts.ModuleResolutionKind.Bundler }),
    noEmit: true,
    skipLibCheck: true,
  };
  const files = collectSources(root);
  const program = ts.createProgram({ rootNames: files, options });
  const checker = program.getTypeChecker();
  const fileSet = new Set(files.map((f) => path.resolve(f)));
  const violations: ExpoFsCastViolation[] = [];

  for (const sf of program.getSourceFiles()) {
    if (!fileSet.has(path.resolve(sf.fileName))) continue;
    const visit = (node: ts.Node) => {
      let inner: ts.Expression | null = null;
      let kind = "";
      if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
        const target = node.type;
        const expr = unwrap(node.expression);
        if (isNeverKeyword(target)) {
          inner = expr;
          kind = "as never";
        } else if ((ts.isAsExpression(expr) || ts.isTypeAssertionExpression(expr)) && isUnknownKeyword(expr.type)) {
          inner = unwrap(expr.expression);
          kind = "as unknown as " + target.getText(sf);
        } else if (isUnknownKeyword(target)) {
          // A bare `as unknown` already erases the real type for whatever consumes it.
          // `(x as unknown) as T` puts parentheses between the inner and outer cast.
          let parent: ts.Node = node.parent;
          while (parent && ts.isParenthesizedExpression(parent)) parent = parent.parent;
          const wrappedByOuterCast =
            parent &&
            (ts.isAsExpression(parent) || ts.isTypeAssertionExpression(parent)) &&
            unwrap(parent.expression) === node;
          if (!wrappedByOuterCast) {
            inner = expr;
            kind = "as unknown";
          }
        }
      }
      if (inner) {
        const names = expoFsTypeNames(checker, checker.getTypeAtLocation(inner));
        if (names.length > 0) {
          violations.push({
            file: path.relative(root, sf.fileName).replace(/\\/g, "/"),
            line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
            expoType: names.join("|"),
            cast: kind,
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  return { violations, scannedFiles: files.length };
}

export function formatExpoFsCastViolations(violations: readonly ExpoFsCastViolation[]): string[] {
  return violations.map(
    (v) => `${v.file}:${v.line} expo-file-system ${v.expoType} cast with "${v.cast}" hides the real Expo type`,
  );
}
