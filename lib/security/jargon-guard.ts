/**
 * SEC-115: user-visible UI text must use the plain-language glossary.
 * Parses syntax only; imports, identifiers, routes, test IDs and logs are not user-visible text.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

export const JARGON_TERMS: readonly { term: string; pattern: RegExp; replacement: string }[] = [
  { term: "sealed sender", pattern: /\b(?:sealed[ -](?:sender|messag(?:e|es|ing))|anonymous delivery)\b/i, replacement: "hiding who sent a message" },
  { term: "identified delivery", pattern: /\b(?:identified delivery|non-anonymous)\b/i, replacement: "showing the server who sent a message" },
  { term: "delivery key", pattern: /\bdelivery(?: access)? keys?\b/i, replacement: "invite code" },
  { term: "identity key", pattern: /\b(?:(?:master |account )?identity keys?|master identity|account identity|MIK)\b/i, replacement: "security identity" },
  { term: "identity changed", pattern: /\b(?:key changed|(?<!security )identity (?:changed|differs)|new identity)\b/i, replacement: "security identity changed" },
  { term: "strict mode", pattern: /\bstrict mode\b/i, replacement: "ask me before their new devices get my messages" },
  { term: "key transparency", pattern: /\b(?:key[ -]transparency|transparency logs?|key logs?|directory lookups?)\b|\bKT\b/i, replacement: "the server's public record of accounts" },
  { term: "witness", pattern: /\b(?:witness(?:es|\(es\))?|unwitnessed|quorums?|co-?signatures?)\b/i, replacement: "independent checkers" },
  { term: "server pin", pattern: /\b(?:[Pp]inned|[Pp]inning|[Uu]npinned)\b|(?<![\w-])pins?(?![\w-])|\b(?:TLS|security|backup|server) pins?\b|\bPin \(from the server/, replacement: "server security code" },
  { term: "fingerprint", pattern: /\bfingerprints?\b/i, replacement: "server security code or Security ID" },
  { term: "leaf pinning", pattern: /\bleaf(?: pinning| certificates?)?\b/i, replacement: "the server's own certificate" },
  { term: "certificate authority", pattern: /\b(?:certificate authorit(?:y|ies)|trust anchors?)\b/i, replacement: "certificate issuer" },
  { term: "federation", pattern: /\b(?:federat(?:ion|ed|ions)|remote servers?)\b/i, replacement: "other servers" },
  { term: "home server", pattern: /\bhome servers?\b/i, replacement: "your server" },
  { term: "allow-list", pattern: /\ballow[ -]?list(?:ed|s)?\b/i, replacement: "approved list" },
  { term: "server-to-server", pattern: /\b(?:server-to-server|S2S)\b/i, replacement: "between servers" },
  { term: "mesh", pattern: /\bmesh(?:es)?\b/i, replacement: "nearby offline messaging" },
  { term: "radios", pattern: /\b(?:radios|radio visibility)\b/i, replacement: "Bluetooth and Wi-Fi" },
  { term: "transport", pattern: /\btransports?\b/i, replacement: "connection type" },
  { term: "peer", pattern: /\bpeers?\b/i, replacement: "contact or nearby phone" },
  { term: "BLE", pattern: /\b(?:BLE|Bluetooth Low Energy)\b/i, replacement: "Bluetooth" },
  { term: "relay", pattern: /\brelay(?:s|ed|ing)?\b/i, replacement: "passed on by another phone" },
  { term: "ping", pattern: /\bping(?:s|ed|ing)?\b/i, replacement: "test connection" },
  { term: "USK", pattern: /\b(?:USK|DSK)\b/i, replacement: "account key" },
  { term: "rotate key", pattern: /\b(?:rotat(?:e|es|ed|ing)|rotation of) (?:(?:the|this|your|a|my|their|delivery|access|account|device|identity|security|phone's) )*keys?\b|\bkeys? (?:was |were )?rotated\b|\bkey rotation\b/i, replacement: "replace with a new one" },
  { term: "encrypted database", pattern: /\b(?:encrypted databases?|SQLCipher)\b/i, replacement: "chats on this phone" },
  { term: "secure hardware", pattern: /\b(?:secure hardware|secure enclave|StrongBox)\b|\bTEE\b/i, replacement: "your phone's secure chip" },
  { term: "native crypto", pattern: /\b(?:native crypto(?: module)?|Argon2(?:id)?|key[ -]vault)\b/i, replacement: "the app's security component" },
  { term: "session", pattern: /\b(?:secure sessions?|sessions? expired)\b/i, replacement: "secure connection or linked phones" },
  { term: "backup share", pattern: /\b(?:backup shares?|(?:another|each|this|your|recovery) share|share (?:\{…\}|\d+))/i, replacement: "backup piece" },
  { term: "passphrase", pattern: /\bpass[ -]?phrases?\b/i, replacement: "password" },
  { term: "duress", pattern: /\bduress\b/i, replacement: "emergency erase" },
  { term: "co-sign", pattern: /\bco-?sign(?:s|ed|ing)?\b/i, replacement: "approve together" },
  { term: "pending device", pattern: /\b(?:linked\s*[—–-]\s*pending|pending devices?|device is pending)\b/i, replacement: "waiting" },
  { term: "intranet", pattern: /\bintranet\b/i, replacement: "private network" },
  { term: "WebSocket", pattern: /\bweb[ -]?sockets?\b/i, replacement: "connection to your server" },
  { term: "FCM", pattern: /\b(?:FCM|Firebase Cloud Messaging|Google Push)\b/i, replacement: "Google notifications" },
  { term: "telemetry", pattern: /\b(?:GlitchTip|DSN|collector endpoint|telemetry)\b/i, replacement: "crash report service" },
  { term: "APK", pattern: /\bAPKs?\b/i, replacement: "app update file" },
  { term: "SHA-256", pattern: /\bSHA-?256\b/i, replacement: "security check" },
  { term: "libsignal", pattern: /\b(?:libsignal|post-quantum)\b/i, replacement: "quantum-safe encryption" },
  { term: "link fragment", pattern: /\b(?:link fragments?|URL quer(?:y|ies))\b/i, replacement: "plain description without link internals" },
  { term: "metadata", pattern: /\bmetadata\b/i, replacement: "details" },
  { term: "signed link", pattern: /\bsigned (?:QR|link|links)\b|\bsigned (?:with|by)\b/i, replacement: "approved" },
  { term: "cryptographic internals", pattern: /\b(?:pre-?keys?|ratchet(?:s|ing)?|(?:PQ)?X3DH|nonces?)\b/i, replacement: "plain description of secure messaging" },
];

export interface JargonAllowEntry {
  id: string;
  file: string;
  reason: string;
  /** Exact visible texts. Omitted only for the Advanced section itself. */
  texts?: readonly string[];
}

const warning = (id: string, file: string, reason: string, texts: string[]): JargonAllowEntry => ({ id, file, reason, texts });

export const JARGON_ALLOWLIST: readonly JargonAllowEntry[] = [
  {
    id: "advanced",
    file: "components/settings/advanced-section.tsx",
    reason: "By design: the Advanced section is the one place users choose to open for technical options.",
  },
  warning("server-add-confirmation", "app/server-add.tsx", "By design: server confirmation text must remain exactly as written.", [
    "Not pinned — development builds only.",
    "Check the server's fingerprint",
    "Compare this fingerprint with the one the server's admin gave you (in person, or over a channel you already trust). Continue only if every group matches.",
    "Certificate authority",
    "The fingerprint matches — trust it",
  ]),
  warning("server-trust-gate", "components/servers/server-trust-gate.tsx", "By design: the server trust gate is a security confirmation that must remain unchanged.", [
    ") is really your server: compare its fingerprint with the one the server's admin published.",
    "Show the server's fingerprint",
    "Certificate authority",
    "sha256/…",
    "Or type the pin the admin gave you",
    "Use this pin",
    "This server is not set up for a secure connection in this build of the app. Use another server or ask its admin for a pinned https address.",
    "Enter the new pin",
  ]),
  warning("group-identity", "app/GroupInfo.tsx", "By design: group identity-change badges and paused-message warnings must remain unchanged.", [
    "Key changed",
    "Identity key changed · messages paused until you check the safety number",
  ]),
  warning("group-confirm-identity", "app/group-membership-confirm.tsx", "By design: the group membership identity-change badge must remain unchanged.", [
    "Key changed",
  ]),
  warning("safety-identity", "app/safety-number.tsx", "By design: the contact identity-change warning must remain unchanged.", [
    "This contact's identity changed. The number below is for their new identity. Compare it with them in person before you accept it.",
    "Accept new identity",
  ]),
  warning("identity-banner", "components/identity/identity-alert-banner.tsx", "By design: identity-change and transparency check-failure warnings must remain unchanged.", [
    "Identity changed",
    "{…}'s identity changed. Sending is blocked until you check their safety number and accept the new identity.",
    "{…}'s identity changed. They won't get your group messages until you check their safety number and accept it.",
    "{…}'s device list is missing from the transparency log and was not used.",
    "Identity differs from your backup",
  ]),
  warning("contact-qr-warning", "app/contact-qr.tsx", "By design: the contact QR security warning must remain unchanged.", [
    "Security warning: the master identity key fingerprint does not match the verified device list.",
  ]),
  warning("kt-warnings", "components/identity/kt-witness-card.tsx", "By design: independent-checker failure warnings and their status card must remain unchanged.", [
    "Key Transparency Witnesses",
    "Verified by {…} of {…} witnesses (quorum {…})",
    "Key log: no independent witnesses (M = 0 intranet mode)",
    "Key log not confirmed by witnesses (cosignatures are stale)",
    "Key log not confirmed by witnesses ({…}/{…} valid)",
    "Key transparency checks are disabled for this build",
    "Existing chats keep working, but adding new contacts or verifying new devices is paused until witnesses confirm the key log.",
    "Server witness list changed",
    "witness(es) with quorum M =",
    "Checking witnesses...",
    "Check witness checkpoint",
  ]),
  warning("federated-warning", "components/federation/federated-domain-badge.tsx", "By design: the warning that another server has no independent checkers must remain unchanged.", [
    "No KT witnesses (M=0)",
    ", no key transparency witnesses",
  ]),
  warning("hardware-warning", "components/identity/hardware-key-warning.tsx", "By design: hardware-key failure warnings must remain unchanged.", [
    "Your phone's screen lock (PIN, pattern, password, passcode or biometrics) was changed or removed, so the phone's secure hardware erased the key that protected your encryption keys. This is a safety feature, not an attack. This phone can no longer open its encrypted data: set it up again (link it from another device or use your recovery code). Your account and your other devices are not affected.",
    "Your keys on this phone are stored in software, although it has secure hardware (Secure Enclave / StrongBox / TEE). Hardware protection is now required, and keys are never moved silently. Set this phone up again (link it from another device or use your recovery code) to get hardware-protected keys. Your account and your other devices are not affected.",
    "Secure hardware failed",
    "This phone's secure hardware (Secure Enclave / StrongBox / TEE) {…}. For your safety the app will NOT fall back to weaker software keys. Restart the phone and try again; if it keeps failing, your hardware key may have been reset (for example after changing the screen lock) and this device must be set up again.",
  ]),
  warning("app-gate-warning", "components/app-gate.tsx", "By design: this check-failure warning stops an app build that cannot verify the server.", [
    "This build has no key-transparency key, so it cannot check that the server shows everyone the same devices. It will not run. Install an official build.",
  ]),
  warning("identified-delivery-warning", "components/chat/identified-delivery-banner.tsx", "By design: the privacy warning about revealing the sender must remain unchanged.", [
    "This contact's server does not support anonymous delivery. Messages are waiting until you allow identified delivery in chat settings.",
    "Open chat settings to manage identified delivery",
  ]),
  warning("software-protection-warning", "components/identity/app-lock-card.tsx", "By design: this security warning tells the user that chats have weaker protection without a secure chip.", [
    "This phone has no secure hardware for keys, so your local chats are protected by your app PIN only (weaker protection). Use a long PIN.",
  ]),
  warning("mesh-visibility", "components/mesh/mesh-card.tsx", "By design: the nearby-phone visibility notice and its confirmation button must remain unchanged.", [
    "Radio visibility notice",
    "Enabling Mesh lets nearby Bluetooth and Wi-Fi scanners detect that a GDOT-chat device is nearby while radios are active. Messages stay end-to-end encrypted with hourly rotating routing tags.",
    "Enable Mesh",
  ]),
];

export interface VisibleText {
  file: string;
  line: number;
  text: string;
}

export interface JargonViolation extends VisibleText {
  term: string;
  replacement: string;
}

export function normalizeVisibleText(text: string): string {
  return text
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

const UI_PROPERTY = /^(?:label|labels|title|subtitle|placeholder|text|description|message|hint|caption|detail|details|summary|body|heading|header|footer|info|help|helpText|error|warning|notice|tooltip|prompt|headerTitle|headerBackTitle|tabBarLabel|tabBarAccessibilityLabel|accessibilityLabel|accessibilityHint)$/i;

function isUiProperty(name: string): boolean {
  return UI_PROPERTY.test(name) || /(?:Label|Title|Placeholder|Text|Hint|Description|Subtitle|Message|Caption|Summary)$/.test(name);
}

/** Extracts rendered JSX content, user-facing props and alert text, following local values. */
export function extractVisibleText(file: string, source: string): VisibleText[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, /\.[jt]sx$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const variables = new Map<string, ts.Node[]>();
  const record = (name: string, node: ts.Node) => {
    const list = variables.get(name);
    if (list) list.push(node);
    else variables.set(name, [node]);
  };
  const properties = new Map<string, ts.Node[]>();
  const recordProperty = (name: string, node: ts.Node) => {
    const list = properties.get(name);
    if (list) list.push(node);
    else properties.set(name, [node]);
  };

  const index = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && n.initializer) {
      if (ts.isIdentifier(n.name)) record(n.name.text, n.initializer);
      else if (ts.isArrayBindingPattern(n.name) && ts.isCallExpression(n.initializer) && /(?:^|\.)useState$/.test(n.initializer.expression.getText(sf))) {
        const [value] = n.name.elements;
        if (value && ts.isBindingElement(value) && ts.isIdentifier(value.name)) {
          for (const arg of n.initializer.arguments) record(value.name.text, arg);
        }
      }
    } else if (ts.isFunctionDeclaration(n) && n.name) {
      record(n.name.text, n);
    } else if (ts.isBinaryExpression(n) && (n.operatorToken.kind === ts.SyntaxKind.EqualsToken || n.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken) && ts.isIdentifier(n.left)) {
      record(n.left.text, n.right);
    }
    if (ts.isPropertyAssignment(n)) {
      const name = ts.isIdentifier(n.name) || ts.isStringLiteral(n.name) ? n.name.text : n.name.getText(sf);
      recordProperty(name, n.initializer);
    } else if (ts.isShorthandPropertyAssignment(n)) {
      recordProperty(n.name.text, n.name);
    } else if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "push" && ts.isIdentifier(n.expression.expression)) {
      for (const arg of n.arguments) record(n.expression.expression.text, arg);
    }
    ts.forEachChild(n, index);
  };
  index(sf);

  const results: VisibleText[] = [];
  const seenResults = new Set<string>();

  const add = (n: ts.Node, raw: string) => {
    const text = normalizeVisibleText(raw);
    if (!text) return;
    const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    const key = String(n.pos) + ":" + String(n.end) + ":" + text;
    if (seenResults.has(key)) return;
    seenResults.add(key);
    results.push({ file, line, text });
  };

  const follow = (name: string, stack: Set<ts.Node>) => {
    for (const value of variables.get(name) ?? []) valueExpr(value, stack);
  };

  const returns = (fn: ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction, stack: Set<ts.Node>) => {
    if (!fn.body) return;
    if (!ts.isBlock(fn.body)) {
      valueExpr(fn.body, stack);
      return;
    }
    const walk = (n: ts.Node) => {
      if (ts.isFunctionLike(n)) return;
      if (ts.isReturnStatement(n)) {
        if (n.expression) valueExpr(n.expression, stack);
        return;
      }
      ts.forEachChild(n, walk);
    };
    fn.body.statements.forEach(walk);
  };

  const flatten = (n: ts.Node): string | null => {
    if (ts.isParenthesizedExpression(n)) return flatten(n.expression);
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text;
    if (ts.isTemplateExpression(n)) return n.head.text + n.templateSpans.map((s) => "{…}" + s.literal.text).join("");
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      return (flatten(n.left) ?? "{…}") + (flatten(n.right) ?? "{…}");
    }
    return null;
  };

  function nestedExpressions(n: ts.Node, stack: Set<ts.Node>): void {
    if (ts.isTemplateExpression(n)) n.templateSpans.forEach((s) => valueExpr(s.expression, stack));
    else if (ts.isParenthesizedExpression(n)) nestedExpressions(n.expression, stack);
    else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      for (const side of [n.left, n.right]) {
        if (flatten(side) !== null) nestedExpressions(side, stack);
        else valueExpr(side, stack);
      }
    }
  }

  function valueExpr(n: ts.Node | undefined, stack: Set<ts.Node> = new Set()): void {
    if (!n || stack.has(n)) return;
    const next = new Set(stack);
    next.add(n);

    if (ts.isJsxExpression(n) || ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isNonNullExpression(n)) {
      valueExpr(n.expression, next);
    } else if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateExpression(n)) {
      add(n, flatten(n) ?? "");
      nestedExpressions(n, next);
    } else if (ts.isConditionalExpression(n)) {
      valueExpr(n.whenTrue, next);
      valueExpr(n.whenFalse, next);
    } else if (ts.isBinaryExpression(n)) {
      const op = n.operatorToken.kind;
      if (op === ts.SyntaxKind.AmpersandAmpersandToken) valueExpr(n.right, next);
      else if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
        valueExpr(n.left, next);
        valueExpr(n.right, next);
      } else if (op === ts.SyntaxKind.PlusToken) {
        add(n, flatten(n) ?? "");
        nestedExpressions(n, next);
      }
    } else if (ts.isIdentifier(n)) {
      follow(n.text, next);
    } else if (ts.isPropertyAccessExpression(n)) {
      for (const value of properties.get(n.name.text) ?? []) valueExpr(value, next);
    } else if (ts.isArrayLiteralExpression(n)) {
      n.elements.forEach((e) => valueExpr(e, next));
    } else if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "join") {
      valueExpr(n.expression.expression, next);
    } else if (ts.isCallExpression(n)) {
      if (ts.isIdentifier(n.expression)) {
        for (const value of variables.get(n.expression.text) ?? []) {
          if (ts.isFunctionDeclaration(value) || ts.isArrowFunction(value) || ts.isFunctionExpression(value)) returns(value, next);
        }
      }
    }
  }

  const visit = (n: ts.Node): void => {
    if (ts.isJsxText(n)) {
      add(n, n.text);
    } else if (ts.isJsxExpression(n) && (ts.isJsxElement(n.parent) || ts.isJsxFragment(n.parent))) {
      valueExpr(n);
    } else if (ts.isJsxAttribute(n) && isUiProperty(n.name.getText(sf))) {
      valueExpr(n.initializer);
    } else if (ts.isPropertyAssignment(n)) {
      const name = ts.isIdentifier(n.name) || ts.isStringLiteral(n.name) ? n.name.text : n.name.getText(sf);
      if (isUiProperty(name)) valueExpr(n.initializer);
    } else if (ts.isCallExpression(n)) {
      const callee = n.expression.getText(sf);
      if (callee === "Alert.alert" || callee === "Alert.prompt") {
        valueExpr(n.arguments[0]);
        valueExpr(n.arguments[1]);
        valueExpr(n.arguments[2]);
      } else if (/^AccessibilityInfo\.announceForAccessibility(?:WithOptions)?$/.test(callee)) {
        valueExpr(n.arguments[0]);
      } else if (ts.isIdentifier(n.expression)) {
        if (/^set\w*(?:Error|Notice|Message|Warning)$/.test(callee)) {
          valueExpr(n.arguments[0]);
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);

  // Join adjacent JSX text fragments so a phrase split across lines or nested elements is still caught.
  const combine = (n: ts.Node): void => {
    if ((ts.isJsxElement(n) || ts.isJsxFragment(n)) && n.children.length > 1) {
      const pieces: string[] = [];
      for (const child of n.children) {
        if (ts.isJsxText(child)) pieces.push(child.text);
        else if (ts.isJsxExpression(child) && child.expression && flatten(child.expression) !== null) pieces.push(flatten(child.expression) ?? "");
        else pieces.push(" | ");
      }
      const combined = normalizeVisibleText(pieces.join(""));
      if (combined && !combined.includes(" | ")) {
        const item = { file, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, text: combined };
        const separate = new Set(pieces.flatMap((piece) => findJargon({ ...item, text: normalizeVisibleText(piece) }).map((v) => v.term)));
        if (findJargon(item).some((v) => !separate.has(v.term))) add(n, combined);
      }
    }
    ts.forEachChild(n, combine);
  };
  combine(sf);
  return results;
}

const BIOMETRIC_FINGERPRINT = [
  /\bunlock(?:ing)? with (?:your |a )?fingerprint\b/gi,
  /\bfingerprints?(?: or Face ID)? (?:unlock|shortcut|setting|settings|sensor)\b/gi,
  /\b(?:use|enable|disable|turn on|turn off|add|enroll) (?:your |a )?fingerprint\b(?!'s)/gi,
  /\bfingerprint or (?:your )?(?:app PIN|Face ID|another|device PIN|biometrics?)\b/gi,
  /\b(?:try|try again) with fingerprint\b/gi,
];

export function findJargon(item: VisibleText): JargonViolation[] {
  let text = normalizeVisibleText(item.text);
  if (/^(?:Fingerprint|Fingerprints)$/.test(text) && item.file === "components/identity/app-lock-card.tsx") {
    text = "";
  }
  for (const pattern of BIOMETRIC_FINGERPRINT) text = text.replace(pattern, " ");
  return JARGON_TERMS.filter((t) => t.pattern.test(text)).map((t) => ({
    ...item,
    term: t.term,
    replacement: t.replacement,
  }));
}

export function isAllowedJargon(item: VisibleText, allowlist: readonly JargonAllowEntry[] = JARGON_ALLOWLIST): boolean {
  const text = normalizeVisibleText(item.text);
  return allowlist.some((e) => e.file === item.file && (e.texts === undefined || e.texts.some((t) => normalizeVisibleText(t) === text)));
}

export function scanJargonSource(file: string, source: string, allowlist: readonly JargonAllowEntry[] = JARGON_ALLOWLIST): JargonViolation[] {
  const unique = new Map<string, JargonViolation>();
  for (const item of extractVisibleText(file, source)) {
    if (isAllowedJargon(item, allowlist)) continue;
    for (const v of findJargon(item)) {
      const key = v.file + ":" + String(v.line) + ":" + v.term + ":" + v.text;
      if (!unique.has(key)) unique.set(key, v);
    }
  }
  return [...unique.values()];
}

export function scanJargonRepository(root: string): { violations: JargonViolation[]; scannedFiles: number } {
  const violations: JargonViolation[] = [];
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
        violations.push(...scanJargonSource(rel, readFileSync(path.join(root, rel), "utf8")));
      }
    }
  };
  walk("app");
  walk("components");
  return { violations, scannedFiles };
}

export function formatJargonViolations(violations: readonly JargonViolation[]): string[] {
  return violations.map((v) => v.file + ":" + String(v.line) + ' "' + v.text + '" uses "' + v.term + '"; use ' + v.replacement);
}
