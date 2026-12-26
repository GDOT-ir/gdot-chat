/**
 * FEAT-35: Persian/Arabic search normalization shared between TypeScript query
 * preprocessing and SQLite FTS5 triggers (migration 041).
 *
 * Raw message text in `messages.plaintext` is NEVER modified — only the FTS
 * search indexes (`messages_fts` and `messages_fts_words`) and user search
 * queries are normalized.
 *
 * Folding rules:
 *  - Arabic -> Persian letters:
 *      ي (U+064A) -> ی (U+06CC)   Arabic Yeh
 *      ى (U+0649) -> ی (U+06CC)   Alef Maksura
 *      ك (U+0643) -> ک (U+06A9)   Arabic Kaf
 *      ة (U+0629) -> ه (U+0647)   Teh Marbuta
 *      ۀ (U+06C0) -> ه (U+0647)   Heh with Yeh above
 *      أ (U+0623) -> ا (U+0627)   Alef with Hamza above
 *      إ (U+0625) -> ا (U+0627)   Alef with Hamza below
 *      آ (U+0622) -> ا (U+0627)   Alef with Madda above
 *      ٱ (U+0671) -> ا (U+0627)   Alef Wasla
 *      ؤ (U+0624) -> و (U+0648)   Waw with Hamza above
 *    (ئ U+0626 is intentionally preserved to distinguish words like رئیس.)
 *  - Stripped marks (replaced with ""):
 *      U+064B..U+065F (Arabic/Persian tashkil & combining vowel/shadda/sukun marks)
 *      U+0670 (superscript Alef)
 *      U+0640 (tatweel / kashida ـ)
 *  - ZWNJ (U+200C, half-space / نیم‌فاصله):
 *      Replaced with a single ASCII space " " so "می‌روم" and "می روم" match
 *      identically across both trigram (`messages_fts`) and unicode61 word-prefix
 *      (`messages_fts_words`) indexes without fusing separate words.
 */

export const SEARCH_FOLD_PAIRS: readonly (readonly [string, string])[] = Object.freeze([
  ["\u064A", "\u06CC"], // ي -> ی
  ["\u0649", "\u06CC"], // ى -> ی
  ["\u0643", "\u06A9"], // ك -> ک
  ["\u0629", "\u0647"], // ة -> ه
  ["\u06C0", "\u0647"], // ۀ -> ه
  ["\u0623", "\u0627"], // أ -> ا
  ["\u0625", "\u0627"], // إ -> ا
  ["\u0622", "\u0627"], // آ -> ا
  ["\u0671", "\u0627"], // ٱ -> ا
  ["\u0624", "\u0648"], // ؤ -> و
  ["\u200C", " "],      // ZWNJ -> space
  // Tatweel & superscript Alef
  ["\u0640", ""],
  ["\u0670", ""],
  // Tashkil U+064B..U+065F
  ["\u064B", ""],
  ["\u064C", ""],
  ["\u064D", ""],
  ["\u064E", ""],
  ["\u064F", ""],
  ["\u0650", ""],
  ["\u0651", ""],
  ["\u0652", ""],
  ["\u0653", ""],
  ["\u0654", ""],
  ["\u0655", ""],
  ["\u0656", ""],
  ["\u0657", ""],
  ["\u0658", ""],
  ["\u0659", ""],
  ["\u065A", ""],
  ["\u065B", ""],
  ["\u065C", ""],
  ["\u065D", ""],
  ["\u065E", ""],
  ["\u065F", ""],
]);

const STRIP_REGEX = /[\u0640\u064B-\u065F\u0670]/g;

/**
 * Normalize a message or query string for Persian/Arabic-insensitive FTS5 search.
 * Leaves English/Latin text, digits, punctuation, and non-folded letters untouched
 * (whitespace runs collapse to a single space after trimming).
 */
export function normalizeSearchText(input: string): string {
  if (!input) return "";
  let out = input
    .replaceAll("\u064A", "\u06CC")
    .replaceAll("\u0649", "\u06CC")
    .replaceAll("\u0643", "\u06A9")
    .replaceAll("\u0629", "\u0647")
    .replaceAll("\u06C0", "\u0647")
    .replaceAll("\u0623", "\u0627")
    .replaceAll("\u0625", "\u0627")
    .replaceAll("\u0622", "\u0627")
    .replaceAll("\u0671", "\u0627")
    .replaceAll("\u0624", "\u0648")
    .replaceAll("\u200C", " ")
    .replace(STRIP_REGEX, "");
  // Collapse runs created by ZWNJ -> space (or surrounding whitespace) while preserving words.
  out = out.replace(/ +/g, " ").trim();
  return out;
}

/**
 * Build a pure-SQLite nested REPLACE(...) expression identical to the character-level
 * folding in {@link normalizeSearchText}. Used in migration 041 triggers and backfill.
 */
export function sqlNormalizeSearchExpr(columnExpr: string): string {
  let expr = columnExpr;
  for (const [from, to] of SEARCH_FOLD_PAIRS) {
    const fromHex = [...from].map((ch) => ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")).join("");
    const toSql =
      to === ""
        ? "''"
        : to === " "
          ? "' '"
          : `char(0x${to.codePointAt(0)!.toString(16).toUpperCase()})`;
    expr = `replace(${expr}, char(0x${fromHex}), ${toSql})`;
  }
  return expr;
}
