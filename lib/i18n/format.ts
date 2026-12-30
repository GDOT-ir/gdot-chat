/**
 * Locale-aware number, date, time, and size formatters across all 68 locales.
 * Uses pure algorithmic/table-based calendars and local conventions (zero Hermes Intl dependency).
 * Respects the user's Calendar & digits preferences (default / gregorian / local; default / latin / local).
 */
import {
  ARABIC_GREGORIAN_MONTHS,
  EN_MONTHS_SHORT,
  getWeekdayName,
  gregorianToBikramSambat,
  gregorianToEthiopian,
  gregorianToHebrew,
  gregorianToIslamicUmmAlQura,
  toBuddhist,
  toJapaneseEra,
  toMinguo,
  toSolarHijri,
} from "./calendars";
import {
  formatNumberWithConventions,
  getLocaleConventions,
  resolveCalendarSystem,
  resolveDigitSystem,
  toLocaleDigits,
  type CalendarPreference,
  type CalendarSystem,
  type DigitsPreference,
} from "./locale-conventions";
import { LOCALE_META_BY_CODE, type AppLocale } from "./locales-meta";

let activeCalendarPref: CalendarPreference = "default";
let activeDigitsPref: DigitsPreference = "default";

export function getActiveCalendarPreference(): CalendarPreference {
  return activeCalendarPref;
}

export function setActiveCalendarPreference(pref: CalendarPreference): void {
  activeCalendarPref = pref;
}

export function getActiveDigitsPreference(): DigitsPreference {
  return activeDigitsPref;
}

export function setActiveDigitsPreference(pref: DigitsPreference): void {
  activeDigitsPref = pref;
}

export type FormatOverrides = {
  calendar?: CalendarPreference;
  digits?: DigitsPreference;
};

export function formatNumber(
  n: number,
  locale: AppLocale,
  opts?: { digits?: DigitsPreference; useGrouping?: boolean },
): string {
  const digitsPref = opts?.digits ?? activeDigitsPref;
  if (opts?.useGrouping === false) {
    return toLocaleDigits(n, resolveDigitSystem(locale, digitsPref));
  }
  return formatNumberWithConventions(n, locale, digitsPref);
}

/** Format HH:MM using each locale's 12/24h convention and active digit system (zero Intl). */
export function formatTime(
  ms: number,
  locale: AppLocale,
  opts?: FormatOverrides,
): string {
  const d = new Date(ms);
  const conv = getLocaleConventions(locale);
  const digitSystem = resolveDigitSystem(locale, opts?.digits ?? activeDigitsPref);
  const h24 = d.getHours();
  const mm = String(d.getMinutes()).padStart(2, "0");

  if (conv.hourCycle === 24) {
    const hh = String(h24).padStart(2, "0");
    return toLocaleDigits(`${hh}:${mm}`, digitSystem);
  }

  const isPm = h24 >= 12;
  const h12 = h24 % 12 || 12;
  const suffix = isPm ? "PM" : "AM";
  return toLocaleDigits(`${h12}:${mm} ${suffix}`, digitSystem);
}

function formatGregorianDate(
  d: Date,
  locale: AppLocale,
  includeYear: boolean,
  digitSystem: ReturnType<typeof resolveDigitSystem>,
): string {
  const y = d.getFullYear();
  const m = d.getMonth() + 1;
  const day = d.getDate();
  const conv = getLocaleConventions(locale);

  if (locale === "ja" || locale === "zh-Hans" || locale === "zh-Hant") {
    const core = includeYear ? `${y}年${m}月${day}日` : `${m}月${day}日`;
    return toLocaleDigits(core, digitSystem);
  }
  if (locale === "ko") {
    const core = includeYear ? `${y}년 ${m}월 ${day}일` : `${m}월 ${day}일`;
    return toLocaleDigits(core, digitSystem);
  }
  if (locale === "ar") {
    const mName = ARABIC_GREGORIAN_MONTHS[m - 1] ?? "";
    const core = includeYear ? `${day} ${mName} ${y}` : `${day} ${mName}`;
    return toLocaleDigits(core, digitSystem);
  }

  const mName = EN_MONTHS_SHORT[m - 1] ?? String(m);
  let core: string;
  if (conv.dateOrder === "ymd") {
    const mm = String(m).padStart(2, "0");
    const dd = String(day).padStart(2, "0");
    core = includeYear ? `${y}-${mm}-${dd}` : `${mm}-${dd}`;
  } else if (conv.dateOrder === "mdy") {
    core = includeYear ? `${mName} ${day}, ${y}` : `${mName} ${day}`;
  } else {
    core = includeYear ? `${day} ${mName} ${y}` : `${day} ${mName}`;
  }
  return toLocaleDigits(core, digitSystem);
}

function formatCalendarCore(
  d: Date,
  locale: AppLocale,
  cal: CalendarSystem,
  includeYear: boolean,
  digitSystem: ReturnType<typeof resolveDigitSystem>,
): string {
  const gy = d.getFullYear();
  const gm = d.getMonth() + 1;
  const gd = d.getDate();

  switch (cal) {
    case "solar-hijri": {
      const sh = toSolarHijri(gy, gm, gd, locale);
      const core = includeYear ? `${sh.day} ${sh.monthName} ${sh.year}` : `${sh.day} ${sh.monthName}`;
      return toLocaleDigits(core, digitSystem);
    }
    case "buddhist": {
      const be = toBuddhist(gy, gm, gd);
      const core = includeYear ? `${be.day} ${be.monthName} ${be.year}` : `${be.day} ${be.monthName}`;
      return toLocaleDigits(core, digitSystem);
    }
    case "ethiopian": {
      const et = gregorianToEthiopian(gy, gm, gd, locale);
      const core = includeYear ? `${et.monthName} ${et.day}, ${et.year}` : `${et.monthName} ${et.day}`;
      return toLocaleDigits(core, digitSystem);
    }
    case "bikram-sambat": {
      const bs = gregorianToBikramSambat(gy, gm, gd);
      const core = includeYear ? `${bs.year} ${bs.monthName} ${bs.day}` : `${bs.monthName} ${bs.day}`;
      return toLocaleDigits(core, digitSystem);
    }
    case "islamic-umm-al-qura": {
      const hijri = gregorianToIslamicUmmAlQura(gy, gm, gd);
      const core = includeYear ? `${hijri.day} ${hijri.monthName} ${hijri.year} هـ` : `${hijri.day} ${hijri.monthName}`;
      return toLocaleDigits(core, digitSystem);
    }
    case "hebrew": {
      const heb = gregorianToHebrew(gy, gm, gd);
      const core = includeYear ? `${heb.day} ב${heb.monthName} ${heb.year}` : `${heb.day} ב${heb.monthName}`;
      return toLocaleDigits(core, digitSystem);
    }
    case "minguo": {
      const roc = toMinguo(gy, gm, gd);
      const yr = roc.year >= 1 ? `${roc.eraPrefix}${roc.year}年` : `${roc.eraPrefix}${1 - roc.year}年`;
      const core = includeYear ? `${yr}${roc.month}月${roc.day}日` : `${roc.month}月${roc.day}日`;
      return toLocaleDigits(core, digitSystem);
    }
    case "japanese": {
      const jp = toJapaneseEra(gy, gm, gd);
      const yr = jp.eraPrefix
        ? `${jp.eraPrefix}${jp.year === 1 ? "元" : jp.year}年`
        : `${jp.year}年`;
      const core = includeYear ? `${yr}${jp.month}月${jp.day}日` : `${jp.month}月${jp.day}日`;
      return toLocaleDigits(core, digitSystem);
    }
    case "gregorian":
    default:
      return formatGregorianDate(d, locale, includeYear, digitSystem);
  }
}

/** Format a date using the active calendar system, digit system, and locale date order. */
export function formatDate(
  ms: number,
  locale: AppLocale,
  opts: { includeYear?: boolean; includeWeekday?: boolean; calendar?: CalendarPreference; digits?: DigitsPreference } = {},
): string {
  const d = new Date(ms);
  const { includeYear = true, includeWeekday = false, calendar, digits } = opts;
  const cal = resolveCalendarSystem(locale, calendar ?? activeCalendarPref);
  const digitSystem = resolveDigitSystem(locale, digits ?? activeDigitsPref);
  const core = formatCalendarCore(d, locale, cal, includeYear, digitSystem);
  if (includeWeekday) {
    const wd = getWeekdayName(d.getDay(), locale);
    return `${wd} ${core}`;
  }
  return core;
}

export function formatWeekday(ms: number, locale: AppLocale): string {
  return getWeekdayName(new Date(ms).getDay(), locale);
}

export function formatDateTime(
  ms: number,
  locale: AppLocale,
  opts?: FormatOverrides,
): string {
  const sep = locale === "fa" || locale === "prs" || locale === "ps" || locale === "ar" ? "، " : ", ";
  return `${formatDate(ms, locale, opts)}${sep}${formatTime(ms, locale, opts)}`;
}

/** Format byte sizes with locale-appropriate units and active digit system. */
export function formatBytesLocale(
  bytes: number | null | undefined,
  locale: AppLocale,
  opts?: { digits?: DigitsPreference },
): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "";
  const units = LOCALE_META_BY_CODE[locale]?.byteUnits ?? LOCALE_META_BY_CODE.en.byteUnits;
  const digitSystem = resolveDigitSystem(locale, opts?.digits ?? activeDigitsPref);
  const conv = getLocaleConventions(locale);
  const digitize = (s: string) => toLocaleDigits(s, digitSystem);
  if (bytes < 1024) {
    return `${digitize(String(Math.round(bytes)))} ${units[0]}`;
  }
  let v = bytes / 1024;
  let i = 1;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  const s = v < 10 ? v.toFixed(1).replace(/\.0$/, "").replace(".", conv.decimalSeparator) : String(Math.round(v));
  return `${digitize(s)} ${units[i]}`;
}
