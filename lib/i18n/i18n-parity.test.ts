/**
 * i18n parity & formatting guard:
 * - Every locale has the exact same keys and {placeholder} sets as EN_MESSAGES.
 * - Verifies t(), tPlural(), ltrIsolate(), Solar Hijri (Jalali) conversion,
 *   Persian digits, 24-hour time, and translated byte units.
 */
import { describe, expect, it, afterEach } from "vitest";
import {
  getActiveLocale,
  getVazirmatnFontFamily,
  isRtlLocale,
  ltrIsolate,
  resolveLocale,
  setActiveLocale,
  t,
  tPlural,
} from "@/lib/i18n";
import { formatBytesLocale, formatDate, formatNumber, formatTime } from "@/lib/i18n/format";
import { gregorianToJalali, toPersianDigits } from "@/lib/i18n/jalali";
import { EN_MESSAGES, type MessageKey } from "@/locales/en";
import { FA_LOCALE_COMPLETE, FA_MESSAGES } from "@/locales/fa";

function placeholders(template: string): string[] {
  return [...new Set([...template.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]))].sort();
}

afterEach(() => {
  setActiveLocale("en");
});

describe("i18n locale parity", () => {
  it("marks FA locale complete and has identical keys to EN", () => {
    expect(FA_LOCALE_COMPLETE).toBe(true);
    const enKeys = Object.keys(EN_MESSAGES).sort();
    const faKeys = Object.keys(FA_MESSAGES).sort();
    expect(faKeys).toEqual(enKeys);
  });

  it("has non-empty translations and matching {placeholders} for every key in FA", () => {
    const empty: string[] = [];
    const mismatched: string[] = [];
    for (const key of Object.keys(EN_MESSAGES) as MessageKey[]) {
      const en = EN_MESSAGES[key];
      const fa = FA_MESSAGES[key];
      if (!fa || !fa.trim()) empty.push(key);
      const enP = placeholders(en);
      const faP = placeholders(fa);
      if (enP.join(",") !== faP.join(",")) {
        mismatched.push(key + " (en: " + enP.join(",") + " vs fa: " + faP.join(",") + ")");
      }
    }
    expect(empty).toEqual([]);
    expect(mismatched).toEqual([]);
  });

  it("enforces Arian's approved glossary terms in FA", () => {
    expect(FA_MESSAGES["nav.safetyCheckup"]).toBe("بررسی امنیتی");
    expect(FA_MESSAGES["nav.blockedUsers"]).toBe("مخاطبان مسدودشده");
    expect(FA_MESSAGES["language.intro"]).toContain("جی‌دات چت");
  });
});

describe("i18n runtime, plurals, and RTL helpers", () => {
  it("interpolates placeholders and applies Persian digits in fa mode", () => {
    setActiveLocale("en");
    expect(t("about.versionLabel", { version: "1.2.3" })).toBe("Version 1.2.3");
    setActiveLocale("fa");
    expect(t("about.versionLabel", { version: "1.2.3" })).toBe("نسخه ۱.۲.۳");
  });

  it("handles singular and plural forms via tPlural", () => {
    setActiveLocale("en");
    expect(
      tPlural(1, { one: "messageRequest.pending.one", other: "messageRequest.pending.other" }),
    ).toBe("1 pending message");
    expect(
      tPlural(3, { one: "messageRequest.pending.one", other: "messageRequest.pending.other" }),
    ).toBe("3 pending messages");

    setActiveLocale("fa");
    expect(
      tPlural(3, { one: "messageRequest.pending.one", other: "messageRequest.pending.other" }),
    ).toBe("۳ پیام در انتظار");
  });

  it("isolates LTR tokens with Unicode FSI/PDI marks", () => {
    expect(ltrIsolate("@alice@example.org", "fa")).toBe("\u2066@alice@example.org\u2069");
    expect(ltrIsolate("@alice@example.org", "en")).toBe("@alice@example.org");
  });

  it("resolves locale preferences and RTL direction", () => {
    expect(resolveLocale("en")).toBe("en");
    expect(resolveLocale("fa")).toBe("fa");
    expect(isRtlLocale("fa")).toBe(true);
    expect(isRtlLocale("en")).toBe(false);
    expect(getVazirmatnFontFamily("700")).toBe("Vazirmatn-Bold");
    expect(getVazirmatnFontFamily("400")).toBe("Vazirmatn-Regular");
    expect(getActiveLocale()).toBe("en");
  });
});

describe("Jalali calendar, 24h time, Persian digits, and byte units", () => {
  it("converts Gregorian dates to Solar Hijri accurately", () => {
    expect(gregorianToJalali(2026, 3, 21)).toEqual({ year: 1405, month: 1, day: 1 });
    expect(gregorianToJalali(2026, 12, 30)).toEqual({ year: 1405, month: 10, day: 9 });
    expect(gregorianToJalali(2025, 3, 20)).toEqual({ year: 1403, month: 12, day: 30 });
  });

  it("formats dates in Solar Hijri and 24-hour time with Persian digits in fa mode", () => {
    const ts = new Date(2026, 11, 30, 16, 5).getTime();
    expect(formatDate(ts, "fa")).toBe("۹ دی ۱۴۰۵");
    expect(formatDate(ts, "fa", { includeYear: false })).toBe("۹ دی");
    expect(formatTime(ts, "fa")).toBe("۱۶:۰۵");
    expect(toPersianDigits("0123456789")).toBe("۰۱۲۳۴۵۶۷۸۹");
    expect(formatNumber(1234, "fa")).toBe("۱۲۳۴");
  });

  it("formats byte sizes with translated Persian units in fa mode and standard units in en", () => {
    expect(formatBytesLocale(834, "en")).toBe("834 B");
    expect(formatBytesLocale(12 * 1024, "en")).toBe("12 KB");
    expect(formatBytesLocale(834, "fa")).toBe("۸۳۴ بایت");
    expect(formatBytesLocale(12 * 1024, "fa")).toBe("۱۲ کیلوبایت");
    expect(formatBytesLocale(4.2 * 1024 * 1024, "fa")).toBe("۴.۲ مگابایت");
  });
});
