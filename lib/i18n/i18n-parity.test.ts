/**
 * SEC-117: i18n parity, pack integrity, CLDR plurals, Dari Solar Hijri, RTL & device locale guard.
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";

import {
  ALL_LOCALE_CODES,
  ensureLocaleLoaded,
  getActiveLocale,
  getVazirmatnFontFamily,
  isRtlLocale,
  ltrIsolate,
  matchDeviceLocale,
  resolveLocale,
  RTL_LOCALES,
  setActiveLocale,
  t,
  tPlural,
  usesVazirmatnFont,
  VAZIRMATN_LOCALES,
  type AppLocale,
  type PackLocale,
} from "@/lib/i18n";
import { formatBytesLocale, formatDate, formatNumber, formatTime } from "@/lib/i18n/format";
import { gregorianToJalali, toPersianDigits } from "@/lib/i18n/jalali";
import { clearPackCache, EN_KEYS_SORTED, loadLocalePack, verifyAndDecodePack } from "@/lib/i18n/pack-loader";
import { PACK_LOCALE_HASHES } from "@/lib/i18n/pack-manifest";
import { requiredPluralCategories, selectPluralCategory } from "@/lib/i18n/plural-rules";
import { EN_MESSAGES, type MessageKey } from "@/locales/en";

const REPO_ROOT = path.resolve(__dirname, "../..");

function placeholders(template: string): string[] {
  return [...new Set([...template.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]))].sort();
}

afterEach(() => {
  setActiveLocale("en");
  clearPackCache();
});

describe("SEC-117 locale registry, packs, and parity", () => {
  it("registers all 68 locales (en, fa, + 66 additional) and exact 11 RTL locales", () => {
    expect(ALL_LOCALE_CODES).toHaveLength(68);
    expect(new Set(ALL_LOCALE_CODES).size).toBe(68);
    expect([...RTL_LOCALES].sort()).toEqual(
      ["ar", "az-Arab", "bal", "ckb", "fa", "he", "pa-Arab", "prs", "ps", "ug", "ur"],
    );
    expect([...VAZIRMATN_LOCALES].sort()).toEqual(
      ["ar", "az-Arab", "bal", "ckb", "fa", "pa-Arab", "prs", "ps", "ug", "ur"],
    );
    expect(usesVazirmatnFont("he")).toBe(false);
    expect(usesVazirmatnFont("ar")).toBe(true);
  });

  it("verifies committed locale packs and manifest hashes match sources (no stale packs)", () => {
    const out = execFileSync(process.execPath, [path.join(REPO_ROOT, "scripts/build-locale-packs.mjs"), "--check"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    expect(out).toContain("Locale pack check PASSED");
  });

  it("has 100% key and {placeholder} parity for every built pack in PACK_LOCALE_HASHES", async () => {
    const builtCodes = Object.keys(PACK_LOCALE_HASHES) as PackLocale[];
    expect(builtCodes).toContain("fa");
    const enKeys = Object.keys(EN_MESSAGES).sort();

    for (const code of builtCodes) {
      const catalog = await loadLocalePack(code);
      expect(catalog, code).not.toBeNull();
      const pluralSource: Record<string, MessageKey> = {};
      for (const key of enKeys) {
        if (!key.endsWith(".one")) continue;
        const stem = key.slice(0, -4);
        const other = stem + ".other";
        if (!(other in EN_MESSAGES)) continue;
        for (const category of requiredPluralCategories(code)) {
          if (category !== "one" && category !== "other") {
            pluralSource[stem + "." + category] = other as MessageKey;
          }
        }
      }
      const extraPluralKeys = Object.keys(pluralSource);
      expect(Object.keys(catalog!).sort(), code).toEqual([...enKeys, ...extraPluralKeys].sort());
      const empty: string[] = [];
      const mismatched: string[] = [];
      for (const key of extraPluralKeys) {
        const val = catalog![key];
        if (!val || !val.trim()) empty.push(key);
        const expected = placeholders(EN_MESSAGES[pluralSource[key]]).filter((name) => name !== "count");
        const actual = placeholders(val).filter((name) => name !== "count");
        if (expected.join(",") !== actual.join(",")) mismatched.push(code + "." + key + " (" + expected + " vs " + actual + ")");
      }
      for (const key of enKeys as MessageKey[]) {
        const val = catalog![key];
        if (!val || !val.trim()) empty.push(key);
        let enSet = placeholders(EN_MESSAGES[key]);
        let locSet = placeholders(val);
        const dot = key.lastIndexOf(".");
        const stem = key.slice(0, dot);
        const category = key.slice(dot + 1);
        const otherKey = stem + ".other";
        // Plural forms may add or omit the count itself, but no other placeholder.
        if (
          ["zero", "one", "two", "few", "many", "other"].includes(category) &&
          stem + ".one" in EN_MESSAGES &&
          otherKey in EN_MESSAGES
        ) {
          const otherSet = placeholders(EN_MESSAGES[otherKey as MessageKey]);
          const hasOtherCount = otherSet.includes("count");
          const countInvalid = hasOtherCount
            ? category !== "zero" && category !== "one" && category !== "two" && !locSet.includes("count")
            : locSet.includes("count");
          if (countInvalid) mismatched.push(code + "." + key + " (invalid count placeholder)");
          enSet = otherSet.filter((name) => name !== "count");
          locSet = locSet.filter((name) => name !== "count");
        }
        const enP = enSet.join(",");
        const locP = locSet.join(",");
        if (enP !== locP) mismatched.push(`${code}.${key} (${enP} vs ${locP})`);
      }
      expect(empty, code).toEqual([]);
      expect(mismatched, code).toEqual([]);
    }
  });

  it("enforces approved glossary terms in fa pack and omits stale faPendingNote", async () => {
    const fa = await loadLocalePack("fa");
    expect(fa).not.toBeNull();
    expect(fa!["nav.safetyCheckup"]).toBe("بررسی امنیتی");
    expect(fa!["nav.blockedUsers"]).toBe("مخاطبان مسدودشده");
    expect(fa!["language.intro"]).toContain("جی‌دات چت");
    expect("language.faPendingNote" in EN_MESSAGES).toBe(false);
  });
});

describe("Option 3 pack integrity, lazy loading, and English fallback", () => {
  it("decodes valid synthetic gzipped fixture packs and rejects SHA-256 tamper", () => {
    const values = EN_KEYS_SORTED.map((k) => "[fx] " + EN_MESSAGES[k]);
    const gz = new Uint8Array(zlib.gzipSync(Buffer.from(JSON.stringify(values), "utf8")));
    const goodHash = crypto.createHash("sha256").update(gz).digest("hex");

    const ok = verifyAndDecodePack(gz, goodHash);
    expect(ok).not.toBeNull();
    expect(ok!["common.cancel"]).toBe("[fx] Cancel");

    // Flip one byte -> SHA-256 mismatch -> rejected (returns null -> English fallback)
    const tampered = new Uint8Array(gz);
    tampered[tampered.length - 1] ^= 0xff;
    expect(verifyAndDecodePack(tampered, goodHash)).toBeNull();
    expect(verifyAndDecodePack(gz, "0".repeat(64))).toBeNull();
  });

  it("falls back silently to English if a locale has no pack yet", async () => {
    const original = PACK_LOCALE_HASHES.sv;
    clearPackCache();
    delete PACK_LOCALE_HASHES.sv;
    try {
      const resolved = await ensureLocaleLoaded("sv" as AppLocale);
      expect(resolved).toBe("en");
      expect(getActiveLocale()).toBe("en");
      expect(t("common.cancel")).toBe("Cancel");
    } finally {
      if (original !== undefined) PACK_LOCALE_HASHES.sv = original;
    }
  });
});

describe("CLDR plural rules, device locale resolution, and RTL helpers", () => {
  it("selects all 6 CLDR plural categories accurately for Arabic, Slavic, Hebrew, Romanian, and no-plural locales", () => {
    expect(selectPluralCategory(0, "ar")).toBe("zero");
    expect(selectPluralCategory(1, "ar")).toBe("one");
    expect(selectPluralCategory(2, "ar")).toBe("two");
    expect(selectPluralCategory(5, "ar")).toBe("few");
    expect(selectPluralCategory(15, "ar")).toBe("many");
    expect(selectPluralCategory(100, "ar")).toBe("other");

    expect(selectPluralCategory(1, "ru")).toBe("one");
    expect(selectPluralCategory(2, "ru")).toBe("few");
    expect(selectPluralCategory(5, "ru")).toBe("many");
    expect(selectPluralCategory(21, "ru")).toBe("one");
    expect(selectPluralCategory(11, "ru")).toBe("many");

    expect(selectPluralCategory(1, "pl")).toBe("one");
    expect(selectPluralCategory(3, "pl")).toBe("few");
    expect(selectPluralCategory(5, "pl")).toBe("many");

    expect(selectPluralCategory(1, "cs")).toBe("one");
    expect(selectPluralCategory(3, "cs")).toBe("few");
    expect(selectPluralCategory(5, "cs")).toBe("other");

    expect(selectPluralCategory(1, "he")).toBe("one");
    expect(selectPluralCategory(2, "he")).toBe("two");
    expect(selectPluralCategory(3, "he")).toBe("other");

    expect(selectPluralCategory(1, "ja")).toBe("other");
    expect(selectPluralCategory(1, "zh-Hans")).toBe("other");
    expect(selectPluralCategory(1, "tr")).toBe("other");
  });

  it("handles tPlural with fallback to 'other' and Persian digits in fa mode", async () => {
    setActiveLocale("en");
    expect(tPlural(1, { one: "messageRequest.pending.one", other: "messageRequest.pending.other" })).toBe("1 pending message");
    expect(tPlural(3, { one: "messageRequest.pending.one", other: "messageRequest.pending.other" })).toBe("3 pending messages");

    await ensureLocaleLoaded("fa");
    expect(tPlural(3, { one: "messageRequest.pending.one", other: "messageRequest.pending.other" })).toBe("۳ پیام در انتظار");
    expect(t("about.versionLabel", { version: "1.2.3" })).toBe("نسخه ۱.۲.۳");
  });

  it("maps device locale tags including script and region variants", () => {
    expect(matchDeviceLocale("zh-TW")).toBe("zh-Hant");
    expect(matchDeviceLocale("zh-HK")).toBe("zh-Hant");
    expect(matchDeviceLocale("zh-CN")).toBe("zh-Hans");
    expect(matchDeviceLocale("pt-PT")).toBe("pt-PT");
    expect(matchDeviceLocale("pt-BR")).toBe("pt-BR");
    expect(matchDeviceLocale("pa-PK")).toBe("pa-Arab");
    expect(matchDeviceLocale("pa-IN")).toBe("pa-Guru");
    expect(matchDeviceLocale("az-IR")).toBe("az-Arab");
    expect(matchDeviceLocale("az-AZ")).toBe("az-Latn");
    expect(matchDeviceLocale("fa-AF")).toBe("prs");
    expect(matchDeviceLocale("fa-IR")).toBe("fa");
    expect(matchDeviceLocale("ku-IQ")).toBe("ckb");
    expect(matchDeviceLocale("ku-TR")).toBe("kmr");
    expect(matchDeviceLocale("tl-PH")).toBe("fil");
  });

  it("isolates LTR tokens only in RTL locales", () => {
    expect(ltrIsolate("@alice@example.org", "fa")).toBe("\u2066@alice@example.org\u2069");
    expect(ltrIsolate("@alice@example.org", "ar")).toBe("\u2066@alice@example.org\u2069");
    expect(ltrIsolate("@alice@example.org", "en")).toBe("@alice@example.org");
    expect(resolveLocale("en")).toBe("en");
    expect(isRtlLocale("fa")).toBe(true);
    expect(isRtlLocale("en")).toBe(false);
    expect(getVazirmatnFontFamily("700")).toBe("Vazirmatn-Bold");
    expect(getVazirmatnFontFamily("400")).toBe("Vazirmatn-Regular");
  });
});

describe("Jalali calendar (fa + Dari prs), 24h time, digits, and byte units", () => {
  it("converts Gregorian dates to Solar Hijri accurately", () => {
    expect(gregorianToJalali(2026, 3, 21)).toEqual({ year: 1405, month: 1, day: 1 });
    expect(gregorianToJalali(2026, 12, 30)).toEqual({ year: 1405, month: 10, day: 9 });
    expect(gregorianToJalali(2025, 3, 20)).toEqual({ year: 1403, month: 12, day: 30 });
  });

  it("formats fa with Iranian months and prs (Dari) with Afghan months + Persian digits + 24h time", () => {
    const dec30 = new Date(2026, 11, 30, 16, 5).getTime();
    const mar21 = new Date(2026, 2, 21, 9, 30).getTime();
    expect(formatDate(dec30, "fa")).toBe("۹ دی ۱۴۰۵");
    expect(formatDate(dec30, "prs")).toBe("۹ جدی ۱۴۰۵");
    expect(formatDate(mar21, "fa")).toBe("۱ فروردین ۱۴۰۵");
    expect(formatDate(mar21, "prs")).toBe("۱ حمل ۱۴۰۵");
    expect(formatTime(dec30, "fa")).toBe("۱۶:۰۵");
    expect(formatTime(dec30, "prs")).toBe("۱۶:۰۵");
    expect(toPersianDigits("0123456789")).toBe("۰۱۲۳۴۵۶۷۸۹");
    expect(formatNumber(1234, "fa")).toBe("۱٬۲۳۴");
    expect(formatNumber(1234, "prs")).toBe("۱٬۲۳۴");
    expect(formatNumber(1234, "de")).toBe("1.234");
    expect(formatNumber(1234, "fa", { useGrouping: false })).toBe("۱۲۳۴");
    expect(formatNumber(1234, "prs", { useGrouping: false })).toBe("۱۲۳۴");
    expect(formatNumber(1234, "de", { useGrouping: false })).toBe("1234");
  });

  it("formats byte sizes with locale-appropriate units", () => {
    expect(formatBytesLocale(834, "en")).toBe("834 B");
    expect(formatBytesLocale(12 * 1024, "en")).toBe("12 KB");
    expect(formatBytesLocale(834, "fa")).toBe("۸۳۴ بایت");
    expect(formatBytesLocale(12 * 1024, "prs")).toBe("۱۲ کیلوبایت");
    expect(formatBytesLocale(12 * 1024, "fr")).toBe("12 Ko");
    expect(formatBytesLocale(12 * 1024, "ru")).toBe("12 КБ");
  });
});
