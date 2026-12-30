/**
 * Unit tests for:
 * - All 68 locale conventions (calendar defaults, digits defaults, date order, 12/24h, separators, first day of week)
 * - Pure algorithmic/table-based calendars (Solar Hijri fa/prs/ps, Buddhist th, Ethiopian am/ti/om,
 *   Bikram Sambat ne, Islamic Hijri Umm al-Qura ar, Hebrew he, Minguo zh-Hant, Japanese imperial era ja)
 * - Calendar & digits preference overrides (default / gregorian / local; default / latin / local)
 * - Runtime tPlural with per-locale CLDR plural categories (zero/one/two/few/many/other)
 * - Zero translation-status notes (ready/pending/auto-translated/in review) anywhere in catalogs
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";

import {
  ALL_LOCALE_CODES,
  setActiveCalendarPreference,
  setActiveDigitsPreference,
  setActiveLocale,
  tPlural,
  type AppLocale,
} from "@/lib/i18n";
import {
  gregorianToBikramSambat,
  gregorianToEthiopian,
  gregorianToHebrew,
  gregorianToIslamicUmmAlQura,
  toBuddhist,
  toJapaneseEra,
  toMinguo,
  toSolarHijri,
} from "@/lib/i18n/calendars";
import { formatBytesLocale, formatDate, formatDateTime, formatNumber, formatTime } from "@/lib/i18n/format";
import {
  getLocaleConventions,
  LOCALE_CONVENTIONS,
  resolveCalendarSystem,
  resolveDigitSystem,
  toLocaleDigits,
} from "@/lib/i18n/locale-conventions";
import { clearPackCache, EN_KEYS_SORTED, verifyAndDecodePack } from "@/lib/i18n/pack-loader";
import { requiredPluralCategories, selectPluralCategory } from "@/lib/i18n/plural-rules";
import { EN_MESSAGES } from "@/locales/en";

const REPO_ROOT = path.resolve(__dirname, "../..");

afterEach(() => {
  setActiveLocale("en");
  setActiveCalendarPreference("default");
  setActiveDigitsPreference("default");
  clearPackCache();
});

describe("Local conventions across all 68 locales", () => {
  it("defines complete conventions for every registered locale", () => {
    expect(Object.keys(LOCALE_CONVENTIONS).sort()).toEqual([...ALL_LOCALE_CODES].sort());
    for (const code of ALL_LOCALE_CODES) {
      const conv = getLocaleConventions(code);
      expect(["dmy", "mdy", "ymd"]).toContain(conv.dateOrder);
      expect([12, 24]).toContain(conv.hourCycle);
      expect([0, 1, 6]).toContain(conv.firstDayOfWeek);
      expect(conv.decimalSeparator.length).toBeGreaterThan(0);
      expect(conv.groupSeparator.length).toBeGreaterThan(0);
    }
  });

  it("matches Arian's default calendar and digit rules", () => {
    // Solar Hijri + Persian digits
    for (const code of ["fa", "prs", "ps"] as AppLocale[]) {
      expect(resolveCalendarSystem(code, "default")).toBe("solar-hijri");
      expect(resolveDigitSystem(code, "default")).toBe("arabext");
    }
    // Buddhist year (th)
    expect(resolveCalendarSystem("th", "default")).toBe("buddhist");
    expect(resolveDigitSystem("th", "default")).toBe("latn");
    // Ethiopian (am/ti/om)
    for (const code of ["am", "ti", "om"] as AppLocale[]) {
      expect(resolveCalendarSystem(code, "default")).toBe("ethiopian");
      expect(resolveDigitSystem(code, "default")).toBe("latn");
    }
    // Bikram Sambat + Nepali digits
    expect(resolveCalendarSystem("ne", "default")).toBe("bikram-sambat");
    expect(resolveDigitSystem("ne", "default")).toBe("deva");
    // Arabic-Indic & native digits with Gregorian default
    expect(resolveCalendarSystem("ar", "default")).toBe("gregorian");
    expect(resolveCalendarSystem("ar", "local")).toBe("islamic-umm-al-qura");
    expect(resolveDigitSystem("ar", "default")).toBe("arab");
    expect(resolveDigitSystem("bn", "default")).toBe("beng");
    expect(resolveDigitSystem("my", "default")).toBe("mymr");
    expect(resolveDigitSystem("km", "default")).toBe("khmr");
    expect(resolveDigitSystem("lo", "default")).toBe("laoo");
    // Optional local calendars with Gregorian default
    expect(resolveCalendarSystem("he", "default")).toBe("gregorian");
    expect(resolveCalendarSystem("he", "local")).toBe("hebrew");
    expect(resolveCalendarSystem("zh-Hant", "default")).toBe("gregorian");
    expect(resolveCalendarSystem("zh-Hant", "local")).toBe("minguo");
    expect(resolveCalendarSystem("ja", "default")).toBe("gregorian");
    expect(resolveCalendarSystem("ja", "local")).toBe("japanese");
  });
});

describe("Algorithmic & table-based calendar conversions (zero Intl)", () => {
  it("converts Solar Hijri with Iranian (fa), Dari (prs), and Pashto (ps) month names", () => {
    // 2026-12-30 = 1405-10-09 Solar Hijri (Dey / Jadi / Marghumi)
    const faDate = toSolarHijri(2026, 12, 30, "fa");
    const prsDate = toSolarHijri(2026, 12, 30, "prs");
    const psDate = toSolarHijri(2026, 12, 30, "ps");
    expect(faDate).toEqual({ year: 1405, month: 10, day: 9, monthName: "دی" });
    expect(prsDate).toEqual({ year: 1405, month: 10, day: 9, monthName: "جدی" });
    expect(psDate).toEqual({ year: 1405, month: 10, day: 9, monthName: "مرغومی" });
  });

  it("converts Buddhist year (th), Ethiopian (am/ti/om), and Bikram Sambat (ne)", () => {
    expect(toBuddhist(2026, 12, 30)).toEqual({ year: 2569, month: 12, day: 30, monthName: "ธ.ค." });

    // 2026-12-30 = Tahsas 21, 2019 Ethiopian
    const et = gregorianToEthiopian(2026, 12, 30, "am");
    expect(et.year).toBe(2019);
    expect(et.month).toBe(4);
    expect(et.day).toBe(21);
    expect(et.monthName).toBe("ታኅሣሥ");
    expect(gregorianToEthiopian(2026, 12, 30, "om").monthName).toBe("Muddee");

    // 2026-12-30 = BS 2083 Poush 15
    const bs = gregorianToBikramSambat(2026, 12, 30);
    expect(bs.year).toBe(2083);
    expect(bs.month).toBe(9);
    expect(bs.day).toBe(15);
    expect(bs.monthName).toBe("पुस");
  });

  it("converts optional local calendars: Hijri (ar), Hebrew (he), Minguo (zh-Hant), Japanese era (ja)", () => {
    const hijri = gregorianToIslamicUmmAlQura(2026, 12, 30);
    expect(hijri.year).toBe(1448);
    expect(hijri.month).toBe(7); // Rajab
    expect(hijri.monthName).toBe("رجب");

    // 2026-12-30 = 20 Tevet 5787
    const heb = gregorianToHebrew(2026, 12, 30);
    expect(heb.year).toBe(5787);
    expect(heb.month).toBe(4);
    expect(heb.day).toBe(20);
    expect(heb.monthName).toBe("טבת");

    // 2026-12-30 = Minguo 115
    const roc = toMinguo(2026, 12, 30);
    expect(roc).toEqual({ year: 115, month: 12, day: 30, monthName: "12月", eraPrefix: "民國" });

    // Reiwa / Heisei / Showa
    expect(toJapaneseEra(2026, 12, 30)).toEqual({ year: 8, month: 12, day: 30, monthName: "12月", eraPrefix: "令和" });
    expect(toJapaneseEra(2019, 5, 1).eraPrefix).toBe("令和");
    expect(toJapaneseEra(2019, 5, 1).year).toBe(1);
    expect(toJapaneseEra(2019, 4, 30).eraPrefix).toBe("平成");
    expect(toJapaneseEra(1989, 1, 7).eraPrefix).toBe("昭和");
  });
});

describe("Calendar & digits formatting and preference overrides", () => {
  const sampleMs = new Date(2026, 11, 30, 14, 5).getTime();

  it("formats fa with Solar Hijri + Persian digits by default, and switches to Gregorian + 0-9 when requested", () => {
    expect(formatDate(sampleMs, "fa")).toBe("۹ دی ۱۴۰۵");
    expect(formatDate(sampleMs, "fa", { calendar: "gregorian", digits: "latin" })).toBe("30 Dec 2026");
    expect(formatTime(sampleMs, "fa")).toBe("۱۴:۰۵");
    expect(formatTime(sampleMs, "fa", { digits: "latin" })).toBe("14:05");
    expect(formatDateTime(sampleMs, "fa")).toContain("۹ دی ۱۴۰۵");
  });

  it("formats Arabic, Nepali, Bengali, Thai, Hebrew, Japanese, Traditional Chinese with overrides", () => {
    expect(formatDate(sampleMs, "ar")).toBe("٣٠ ديسمبر ٢٠٢٦");
    expect(formatDate(sampleMs, "ar", { calendar: "local" })).toContain("رجب");
    expect(formatDate(sampleMs, "ar", { digits: "latin" })).toBe("30 ديسمبر 2026");

    expect(formatDate(sampleMs, "ne")).toBe("२०८३ पुस १५");
    expect(formatDate(sampleMs, "ne", { calendar: "gregorian", digits: "latin" })).toBe("2026-12-30");

    expect(formatNumber(1234567.89, "bn")).toBe("১,২৩৪,৫৬৭.৮৯");
    expect(formatNumber(1234567.89, "bn", { digits: "latin" })).toBe("1,234,567.89");
    expect(formatNumber(1234567.89, "de")).toBe("1.234.567,89");
    expect(formatBytesLocale(1536, "ar")).toBe("١٫٥ كيلوبايت");

    expect(formatDate(sampleMs, "th")).toBe("30 ธ.ค. 2569");
    expect(formatDate(sampleMs, "he", { calendar: "local" })).toBe("20 בטבת 5787");
    expect(formatDate(sampleMs, "zh-Hant", { calendar: "local" })).toBe("民國115年12月30日");
    expect(formatDate(sampleMs, "ja", { calendar: "local" })).toBe("令和8年12月30日");
  });

  it("converts digits cleanly for all 8 digit systems", () => {
    expect(toLocaleDigits("0123456789", "arabext")).toBe("۰۱۲۳۴۵۶۷۸۹");
    expect(toLocaleDigits("0123456789", "arab")).toBe("٠١٢٣٤٥٦٧٨٩");
    expect(toLocaleDigits("0123456789", "deva")).toBe("०१२३४५६७८९");
    expect(toLocaleDigits("0123456789", "beng")).toBe("০১২৩৪৫৬৭৮৯");
    expect(toLocaleDigits("0123456789", "mymr")).toBe("၀၁၂၃၄၅၆၇၈၉");
    expect(toLocaleDigits("0123456789", "khmr")).toBe("០១២៣៤៥៦៧៨៩");
    expect(toLocaleDigits("0123456789", "laoo")).toBe("໐໑໒໓໔໕໖໗໘໙");
  });
});

describe("CLDR multi-category plurals in pack-loader and runtime", () => {
  it("exposes exact required CLDR plural categories per locale", () => {
    expect(requiredPluralCategories("ar")).toEqual(["zero", "one", "two", "few", "many", "other"]);
    expect(requiredPluralCategories("ru")).toEqual(["one", "few", "many", "other"]);
    expect(requiredPluralCategories("uk")).toEqual(["one", "few", "many", "other"]);
    expect(requiredPluralCategories("be")).toEqual(["one", "few", "many", "other"]);
    expect(requiredPluralCategories("pl")).toEqual(["one", "few", "many", "other"]);
    expect(requiredPluralCategories("cs")).toEqual(["one", "few", "other"]);
    expect(requiredPluralCategories("ro")).toEqual(["one", "few", "other"]);
    expect(requiredPluralCategories("he")).toEqual(["one", "two", "other"]);
    expect(requiredPluralCategories("ja")).toEqual(["other"]);
    expect(requiredPluralCategories("en")).toEqual(["one", "other"]);
  });

  it("decodes { v, x } pack format with extra plural categories and verifies integrity", () => {
    const values = EN_KEYS_SORTED.map((k) => EN_MESSAGES[k]);
    const extras = {
      "messageRequest.pending.few": "{count} ожидающих сообщения",
      "messageRequest.pending.many": "{count} ожидающих сообщений",
    };
    const gz = new Uint8Array(zlib.gzipSync(Buffer.from(JSON.stringify({ v: values, x: extras }), "utf8")));
    const hash = crypto.createHash("sha256").update(gz).digest("hex");
    const decoded = verifyAndDecodePack(gz, hash);
    expect(decoded).not.toBeNull();
    expect(decoded!["messageRequest.pending.few"]).toBe("{count} ожидающих сообщения");
    expect(decoded!["messageRequest.pending.many"]).toBe("{count} ожидающих сообщений");
  });

  it("verifies part-plurals.json exists and has all required categories for all 8 multi-category locales", () => {
    const multi: AppLocale[] = ["ar", "be", "cs", "he", "pl", "ro", "ru", "uk"];
    for (const lang of multi) {
      const p = path.join(REPO_ROOT, "locales/sources", lang, "part-plurals.json");
      expect(fs.existsSync(p), lang).toBe(true);
      const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, string>;
      const expectedExtraCats = requiredPluralCategories(lang).filter((c) => c !== "one" && c !== "other");
      for (const cat of expectedExtraCats) {
        expect(typeof parsed[`messageRequest.pending.${cat}`], `${lang}.${cat}`).toBe("string");
      }
    }
    expect(selectPluralCategory(2, "ar")).toBe("two");
    expect(selectPluralCategory(3, "ru")).toBe("few");
    expect(selectPluralCategory(5, "pl")).toBe("many");
    expect(tPlural(1, { one: "messageRequest.pending.one", other: "messageRequest.pending.other" })).toBe("1 pending message");
  });
});

describe("No translation-status notes anywhere", () => {
  it("contains no pending/auto-translated/in-review/ready status note keys in EN or language picker", () => {
    const forbidden = /pendingNote|autoTranslated|inReview|translationStatus|machineTranslated/i;
    for (const key of Object.keys(EN_MESSAGES)) {
      expect(forbidden.test(key), key).toBe(false);
    }
    const langPicker = fs.readFileSync(path.join(REPO_ROOT, "app/language.tsx"), "utf8");
    expect(/auto-translated|in review|translation pending/i.test(langPicker)).toBe(false);
  });
});
