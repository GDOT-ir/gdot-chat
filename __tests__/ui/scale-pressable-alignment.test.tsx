import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import React from "react";
import { StyleSheet, type ViewStyle } from "react-native";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import ts from "typescript";

import AboutScreen from "@/app/about";
import { RecoveryCodeSetup } from "@/components/identity/recovery-code-setup";
import { SecurePinKeypad } from "@/components/lock/secure-pin-keypad";
import { AdvancedSection } from "@/components/settings/advanced-section";
import { SealedSenderCard } from "@/components/privacy/sealed-sender-card";
import { ServerLegalLinks } from "@/components/servers/server-legal-links";
import { PrimaryButton, SecondaryButton } from "@/components/servers/server-ui";
import { randomId } from "./helpers";

type Node = {
  type?: string;
  props: Record<string, unknown> & { style?: unknown; testID?: string };
  children: (Node | string)[] | null;
  parent: Node | null;
};

let mockServices: Record<string, unknown> = {};

jest.mock("@/lib/services/app-services-context", () => ({
  useAppServices: () => mockServices,
}));

const root = path.resolve(__dirname, "..", "..");

function flat(node: Node): ViewStyle {
  return (StyleSheet.flatten(node.props.style as never) ?? {}) as ViewStyle;
}

function elementChildren(node: Node): Node[] {
  return (node.children ?? []).filter((c): c is Node => typeof c !== "string");
}

/** Locate the full-width animated content container directly inside a ScalePressable. */
function pressableContent(button: Node): { outer: Node; inner: Node } {
  let outer = button;
  let children = elementChildren(outer);
  // Some host wrappers may sit between the test id and the animated content.
  while (
    children.length === 1 &&
    flat(children[0]!).width !== "100%" &&
    elementChildren(children[0]!).length === 1
  ) {
    outer = children[0]!;
    children = elementChildren(outer);
  }
  expect(children).toHaveLength(1);
  const inner = children[0]!;
  expect(flat(inner).width).toBe("100%");
  return { outer: button, inner };
}

function byId(id: string) {
  return pressableContent(screen.getByTestId(id) as unknown as Node);
}

function expectInner(button: { inner: Node }, expected: ViewStyle) {
  expect(flat(button.inner)).toEqual(expect.objectContaining(expected));
}

function makeService(configured: boolean) {
  const service = {
    isConfigured: jest.fn(() => configured),
    getPolicy: jest.fn(async () => (Math.random() < 0.5 ? "contacts" : "anyone")),
    setPolicy: jest.fn(async () => {}),
    rotateDeliveryAccessKey: jest.fn(async () => randomId("key")),
  };
  mockServices = { sealedSenderService: service };
  return service;
}

const LAYOUT_KEYS = new Set([
  "alignItems",
  "alignContent",
  "justifyContent",
  "flexDirection",
  "flexWrap",
  "gap",
  "rowGap",
  "columnGap",
]);

type Layout = Record<string, string>;
type SourceMap = Map<string, string>;
type Index = {
  sf: ts.SourceFile;
  declarations: Map<string, ts.Node[]>;
  imports: Map<string, { file: string; name: string }>;
};

function parse(file: string, text: string) {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

function nodeName(node: ts.Node | undefined): string {
  if (!node) return "";
  if (ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNumericLiteral(node)) return node.text;
  return "";
}

/** Report every ScalePressable whose child-layout rules do not reach its inner container. */
function scanSources(sources: SourceMap, startFiles: string[]) {
  const indexes = new Map<string, Index>();

  function resolveFile(from: string, specifier: string): string | null {
    let base: string;
    if (specifier.startsWith("@/")) base = specifier.slice(2);
    else if (specifier.startsWith(".")) base = path.posix.join(path.posix.dirname(from), specifier);
    else return null;
    for (const suffix of ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]) {
      if (sources.has(base + suffix)) return base + suffix;
    }
    return null;
  }

  function index(file: string): Index {
    const cached = indexes.get(file);
    if (cached) return cached;
    const text = sources.get(file);
    if (text === undefined) throw new Error("Missing source " + file);
    const sf = parse(file, text);
    const result: Index = { sf, declarations: new Map(), imports: new Map() };
    const add = (name: string, node: ts.Node) => {
      const list = result.declarations.get(name) ?? [];
      list.push(node);
      result.declarations.set(name, list);
    };
    for (const st of sf.statements) {
      if (!ts.isImportDeclaration(st) || !st.importClause || !ts.isStringLiteral(st.moduleSpecifier)) continue;
      const target = resolveFile(file, st.moduleSpecifier.text);
      if (!target) continue;
      const clause = st.importClause;
      if (clause.name) result.imports.set(clause.name.text, { file: target, name: clause.name.text });
      if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          result.imports.set(el.name.text, { file: target, name: (el.propertyName ?? el.name).text });
        }
      }
    }
    const visit = (n: ts.Node) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) add(n.name.text, n.initializer);
      if (ts.isFunctionDeclaration(n) && n.name) add(n.name.text, n);
      ts.forEachChild(n, visit);
    };
    visit(sf);
    indexes.set(file, result);
    return result;
  }

  function containers(n: ts.Node | undefined, seen: Set<ts.Node> = new Set()): ts.ObjectLiteralExpression[] {
    if (!n || seen.has(n)) return [];
    const next = new Set(seen);
    next.add(n);
    const go = (x: ts.Node | undefined) => containers(x, next);
    if (ts.isObjectLiteralExpression(n)) return [n];
    if (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isNonNullExpression(n)) {
      return go(n.expression);
    }
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const callName = ts.isPropertyAccessExpression(callee) ? callee.name.text : nodeName(callee);
      if (callName === "create" || callName === "useMemo") return go(n.arguments[0]);
      return go(callee);
    }
    if (ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n)) {
      const body = n.body;
      if (!body) return [];
      if (!ts.isBlock(body)) return go(body);
      const out: ts.ObjectLiteralExpression[] = [];
      const visit = (x: ts.Node) => {
        if (ts.isReturnStatement(x)) out.push(...go(x.expression));
        else if (!ts.isFunctionLike(x)) ts.forEachChild(x, visit);
      };
      ts.forEachChild(body, visit);
      return out;
    }
    if (ts.isIdentifier(n)) {
      const idx = index(n.getSourceFile().fileName);
      const local = idx.declarations.get(n.text);
      if (local) return local.flatMap((d) => go(d));
      const imported = idx.imports.get(n.text);
      if (imported) {
        return (index(imported.file).declarations.get(imported.name) ?? []).flatMap((d) => go(d));
      }
      return [];
    }
    if (ts.isPropertyAccessExpression(n)) return property(n.expression, n.name.text, next);
    return [];
  }

  function property(base: ts.Node, name: string, seen: Set<ts.Node>): ts.ObjectLiteralExpression[] {
    const out: ts.ObjectLiteralExpression[] = [];
    for (const obj of containers(base, seen)) {
      for (const p of obj.properties) {
        if (ts.isPropertyAssignment(p) && nodeName(p.name) === name) out.push(...containers(p.initializer, seen));
      }
    }
    return out;
  }

  function layout(attr: ts.JsxAttribute | undefined): Layout {
    const result: Layout = {};
    function collect(n: ts.Node | undefined) {
      if (!n) return;
      if (ts.isJsxExpression(n)) return collect(n.expression);
      if (ts.isArrayLiteralExpression(n)) {
        n.elements.forEach(collect);
        return;
      }
      if (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSpreadElement(n)) {
        return collect(n.expression);
      }
      if (ts.isConditionalExpression(n)) {
        collect(n.whenTrue);
        collect(n.whenFalse);
        return;
      }
      if (ts.isBinaryExpression(n)) {
        if (n.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken) collect(n.left);
        collect(n.right);
        return;
      }
      for (const obj of containers(n)) {
        for (const p of obj.properties) {
          if (ts.isSpreadAssignment(p)) {
            collect(p.expression);
          } else if (ts.isPropertyAssignment(p)) {
            const name = nodeName(p.name);
            if (LAYOUT_KEYS.has(name)) {
              const value = p.initializer;
              result[name] =
                ts.isStringLiteral(value) || ts.isNumericLiteral(value) ? value.text : value.getText();
            }
          }
        }
      }
    }
    collect(attr?.initializer);
    return result;
  }

  const violations: string[] = [];
  let checked = 0;
  for (const file of startFiles) {
    const { sf } = index(file);
    const visit = (n: ts.Node) => {
      if ((ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) && n.tagName.getText() === "ScalePressable") {
        checked++;
        const attrs = n.attributes.properties.filter(ts.isJsxAttribute);
        const outer = layout(attrs.find((a) => a.name.getText() === "style"));
        const inner = layout(attrs.find((a) => a.name.getText() === "contentStyle"));
        const missing = Object.entries(outer).filter(([key, value]) => inner[key] !== value);
        if (missing.length) {
          const line = sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
          violations.push(
            file + ":" + line + " missing inner " + missing.map(([k, v]) => k + "=" + v).join(", "),
          );
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return { violations, checked };
}

function loadProjectSources(): SourceMap {
  const sources: SourceMap = new Map();
  const walk = (dir: string) => {
    const abs = path.join(root, dir);
    if (!existsSync(abs)) return;
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const rel = dir + "/" + entry.name;
      if (entry.isDirectory()) walk(rel);
      else if (/\.(tsx?|jsx?)$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name)) {
        sources.set(rel, readFileSync(path.join(root, rel), "utf8"));
      }
    }
  };
  walk("app");
  walk("components");
  return sources;
}

afterEach(async () => {
  await cleanup();
  mockServices = {};
});

describe("Sealed Sender alignment", () => {
  it.each([true, false])("centers the cancel-old-invite-links label and keeps it away from both borders (configured: %s)", async (configured) => {
    const service = makeService(configured);
    // Plain-language UI (B): "Cancel old invite links" moved to Settings → Advanced.
    await render(<AdvancedSection items={{}} onToggle={() => undefined} />);
    await fireEvent.press(screen.getByTestId("settings-advanced-toggle"));

    const button = byId("settings-sealed-rotate-key");
    expectInner(button, { alignItems: "center" });
    const outer = flat(button.outer);
    const left = outer.paddingLeft ?? outer.paddingStart ?? outer.paddingHorizontal ?? outer.padding ?? 0;
    const right = outer.paddingRight ?? outer.paddingEnd ?? outer.paddingHorizontal ?? outer.padding ?? 0;
    expect(left).toBeGreaterThan(0);
    expect(right).toBeGreaterThan(0);
    const label = screen.getByText("Cancel old invite links") as unknown as Node;
    let ancestor = label.parent;
    while (ancestor && ancestor !== button.inner) ancestor = ancestor.parent;
    expect(ancestor).toBe(button.inner);

    if (configured) {
      await fireEvent.press(screen.getByTestId("settings-sealed-rotate-key"));
      await waitFor(() => expect(service.rotateDeliveryAccessKey).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.getByTestId("settings-sealed-notice")).toBeTruthy());
      expectInner(byId("settings-sealed-rotate-key"), { alignItems: "center" });
    } else {
      await fireEvent.press(screen.getByTestId("settings-sealed-rotate-key"));
      expect(service.rotateDeliveryAccessKey).not.toHaveBeenCalled();
    }
  });

  it("spaces the title and description inside each policy option without centering them", async () => {
    makeService(true);
    await render(<SealedSenderCard />);
    for (const policy of ["contacts", "anyone"]) {
      const button = byId("settings-sealed-policy-" + policy);
      expectInner(button, { gap: flat(button.outer).gap });
      expect(flat(button.inner).gap).toBeGreaterThan(0);
      expect(flat(button.inner).alignItems).toBeUndefined();
    }
  });
});

describe("Other buttons with inner content layout", () => {
  it("centers short, long, and loading server action buttons", async () => {
    const id = randomId("server");
    const onPress = jest.fn();
    const labels = [id, Array.from({ length: 12 }, () => randomId("word")).join(" ")];
    for (const label of labels) {
      await render(
        <>
          <PrimaryButton testID={id + "-primary"} label={label} onPress={onPress} />
          <SecondaryButton testID={id + "-secondary"} label={label} onPress={onPress} />
        </>,
      );
      for (const suffix of ["-primary", "-secondary"]) {
        expectInner(byId(id + suffix), { alignItems: "center" });
        await fireEvent.press(screen.getByTestId(id + suffix));
      }
      await cleanup();
    }
    expect(onPress).toHaveBeenCalledTimes(labels.length * 2);
    await render(<PrimaryButton testID={id + "-busy"} label={id} busy onPress={onPress} />);
    expectInner(byId(id + "-busy"), { alignItems: "center" });
  });

  it("centers every PIN keypad key and the custom submit button", async () => {
    const submitTestID = randomId("submit");
    const submitLabel = randomId("unlock");
    await render(<SecurePinKeypad onSubmit={jest.fn()} submitTestID={submitTestID} submitLabel={submitLabel} />);
    const digits = Array.from({ length: 10 }, (_, i) => "pin-key-" + i);
    for (const id of [...digits, "pin-key-clear", "pin-key-backspace"]) {
      expectInner(byId(id), { alignItems: "center", justifyContent: "center" });
    }
    expectInner(byId(submitTestID), { alignItems: "center" });
    await fireEvent.press(screen.getByTestId(digits[Math.floor(Math.random() * digits.length)]!));
    expectInner(byId("pin-key-clear"), { alignItems: "center", justifyContent: "center" });
  });

  it("lays out generated server policy links as horizontal rows", async () => {
    const host = randomId("host").replace(/_/g, "-").toLowerCase();
    const prefix = randomId("legal");
    await render(
      <ServerLegalLinks
        testIDPrefix={prefix}
        privacyPolicyUrl={"https://" + host + ".example.com/privacy"}
        termsUrl={"https://" + host + ".example.com/terms"}
        operatorContact={"contact@" + host + ".example.com"}
      />,
    );
    for (const suffix of ["privacy", "terms", "contact"]) {
      const { outer, inner } = byId(prefix + "-" + suffix);
      expect(flat(inner)).toEqual(
        expect.objectContaining({
          flexDirection: "row",
          alignItems: "center",
          gap: flat(outer).gap,
        }),
      );
      expect(elementChildren(inner).length).toBeGreaterThanOrEqual(3);
    }
  });

  it("lays out About screen links horizontally", async () => {
    await render(<AboutScreen />);
    for (const id of ["about-privacy-row", "about-terms-row", "about-licenses-row"]) {
      expectInner(byId(id), { flexDirection: "row", alignItems: "center" });
      expect(flat(byId(id).inner).gap).toBeGreaterThan(0);
    }
  });

  it("keeps recovery-code actions centered when moving between steps", async () => {
    const words = Array.from({ length: 24 }, (_, i) => "word" + i + randomId(""));
    await render(<RecoveryCodeSetup words={words} onConfirmed={jest.fn()} pickPositions={() => [0, 7, 19]} />);
    expectInner(byId("recovery-wrote-down-button"), { alignItems: "center" });
    await fireEvent.press(screen.getByTestId("recovery-wrote-down-button"));
    expectInner(byId("recovery-confirm-button"), { alignItems: "center" });
    let node = (screen.getByText("Show the words again") as unknown as Node).parent;
    while (node && flat(node).width !== "100%") node = node.parent;
    expect(node).not.toBeNull();
    expect(flat(node!).alignItems).toBe("center");
  });
});

describe("Generic ScalePressable layout guard", () => {
  it("detects missing and mismatched inner layouts in inline, local, and imported styles", () => {
    const name = "s" + Math.random().toString(36).slice(2);
    const sources: SourceMap = new Map([
      [
        "components/shared.ts",
        'export function useShared() { return StyleSheet.create({ row: { flexDirection: "row", gap: 7 } }); }',
      ],
      [
        "app/fixture.tsx",
        'import { useShared } from "@/components/shared";\n' +
          "const " + name + ' = StyleSheet.create({ center: { alignItems: "center" } });\n' +
          "export function Fixture() { const shared = useShared(); return <>\n" +
          '<ScalePressable style={{ alignItems: "center" }} />\n' +
          "<ScalePressable style={[" + name + ".center, false && null]} contentStyle={{ alignItems: \"flex-start\" }} />\n" +
          "<ScalePressable style={shared.row} />\n" +
          '<ScalePressable style={shared.row} contentStyle={{ flexDirection: "row", gap: 7 }} />\n' +
          "<ScalePressable style={{ padding: 12 }} />\n" +
          "</>; }",
      ],
    ]);
    const result = scanSources(sources, ["app/fixture.tsx"]);
    expect(result.checked).toBe(5);
    expect(result.violations).toHaveLength(3);
  });

  it("applies every requested child-layout rule to the inner container across app and components", () => {
    const sources = loadProjectSources();
    const files = [...sources].filter(([, text]) => text.includes("<ScalePressable")).map(([file]) => file);
    const result = scanSources(sources, files);
    expect(result.checked).toBeGreaterThan(0);
    expect(result.violations).toEqual([]);
  });
});
