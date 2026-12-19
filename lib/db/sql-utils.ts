/** Escape single quotes for SQL string literals in PRAGMA key. */
export function escapeSqlString(value: string): string {
  return value.replace(/'/g, "''");
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

function stripSqlComments(stmt: string): string {
  return stmt
    .replace(/--[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .trim();
}

/**
 * Split migration SQL into individual statements on top-level semicolons.
 * Respects single/double-quoted literals, line/block comments, and BEGIN ... END blocks
 * (such as CREATE TRIGGER bodies that contain inner semicolons).
 */
export function splitStatements(sql: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let i = 0;
  const n = sql.length;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  let blockDepth = 0;

  while (i < n) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      i++;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'" && next === "'") {
        i += 2;
      } else if (ch === "'") {
        inSingle = false;
        i++;
      } else {
        i++;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"' && next === '"') {
        i += 2;
      } else if (ch === '"') {
        inDouble = false;
        i++;
      } else {
        i++;
      }
      continue;
    }

    if (ch === "-" && next === "-") {
      inLineComment = true;
      i += 2;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 2;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      i++;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      i++;
      continue;
    }

    if (isIdentChar(ch) && !isIdentChar(sql[i - 1])) {
      let j = i;
      while (j < n && isIdentChar(sql[j])) j++;
      const word = sql.slice(i, j).toUpperCase();
      if (word === "BEGIN" || word === "CASE") {
        blockDepth++;
      } else if (word === "END" && blockDepth > 0) {
        blockDepth--;
      }
      i = j;
      continue;
    }

    if (ch === ";" && blockDepth === 0) {
      const raw = sql.slice(start, i).trim();
      if (raw.length > 0 && stripSqlComments(raw).length > 0) {
        statements.push(raw);
      }
      start = i + 1;
    }
    i++;
  }

  const tail = sql.slice(start).trim();
  if (tail.length > 0 && stripSqlComments(tail).length > 0) {
    statements.push(tail);
  }
  return statements;
}
