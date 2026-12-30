/**
 * Local calendar, digit, date-order, hour-cycle, number-separator, and first-day-of-week
 * conventions for all 68 GDOT-chat locales.
 * Pure data + algorithmic digit conversion — zero dependency on Hermes Intl.
 */
import type { AppLocale } from "./locales-meta";

export type CalendarSystem =
  | "gregorian"
  | "solar-hijri"
  | "buddhist"
  | "ethiopian"
  | "bikram-sambat"
  | "islamic-umm-al-qura"
  | "hebrew"
  | "minguo"
  | "japanese";

export type DigitSystem =
  | "latn"
  | "arabext"
  | "arab"
  | "deva"
  | "beng"
  | "mymr"
  | "khmr"
  | "laoo";

export type CalendarPreference = "default" | "gregorian" | "local";
export type DigitsPreference = "default" | "latin" | "local";

export type LocaleConventions = {
  defaultCalendar: CalendarSystem;
  localCalendar: CalendarSystem;
  defaultDigits: DigitSystem;
  localDigits: DigitSystem;
  dateOrder: "dmy" | "mdy" | "ymd";
  hourCycle: 12 | 24;
  decimalSeparator: string;
  groupSeparator: string;
  /** 0 = Sunday, 1 = Monday, 6 = Saturday */
  firstDayOfWeek: 0 | 1 | 6;
};

const DIGIT_TABLES: Record<DigitSystem, readonly string[]> = {
  latn: ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"],
  arabext: ["۰", "۱", "۲", "۳", "۴", "۵", "۶", "۷", "۸", "۹"],
  arab: ["٠", "١", "٢", "٣", "٤", "٥", "٦", "٧", "٨", "٩"],
  deva: ["०", "१", "२", "३", "४", "५", "६", "७", "८", "९"],
  beng: ["০", "১", "২", "৩", "৪", "৫", "৬", "৭", "৮", "৯"],
  mymr: ["၀", "၁", "၂", "၃", "၄", "၅", "၆", "၇", "၈", "၉"],
  khmr: ["០", "១", "២", "៣", "៤", "៥", "៦", "៧", "៨", "៩"],
  laoo: ["໐", "໑", "໒", "໓", "໔", "໕", "໖", "໗", "໘", "໙"],
};

export const CALENDAR_DISPLAY_NAMES: Record<CalendarSystem, string> = {
  gregorian: "Gregorian",
  "solar-hijri": "Solar Hijri",
  buddhist: "Buddhist (BE)",
  ethiopian: "Ethiopian",
  "bikram-sambat": "Bikram Sambat",
  "islamic-umm-al-qura": "Hijri (Umm al-Qura)",
  hebrew: "Hebrew",
  minguo: "Minguo",
  japanese: "Japanese Era",
};

function c(
  dateOrder: "dmy" | "mdy" | "ymd",
  hourCycle: 12 | 24,
  decimalSeparator: string,
  groupSeparator: string,
  firstDayOfWeek: 0 | 1 | 6,
  overrides: Partial<Pick<LocaleConventions, "defaultCalendar" | "localCalendar" | "defaultDigits" | "localDigits">> = {},
): LocaleConventions {
  return {
    defaultCalendar: overrides.defaultCalendar ?? "gregorian",
    localCalendar: overrides.localCalendar ?? overrides.defaultCalendar ?? "gregorian",
    defaultDigits: overrides.defaultDigits ?? "latn",
    localDigits: overrides.localDigits ?? overrides.defaultDigits ?? "latn",
    dateOrder,
    hourCycle,
    decimalSeparator,
    groupSeparator,
    firstDayOfWeek,
  };
}

export const LOCALE_CONVENTIONS: Readonly<Record<AppLocale, LocaleConventions>> = {
  // Core
  en: c("mdy", 12, ".", ",", 0),
  fa: c("dmy", 24, "٫", "٬", 6, { defaultCalendar: "solar-hijri", defaultDigits: "arabext" }),

  // Solar Hijri + Persian digits (Afghan months)
  prs: c("dmy", 24, "٫", "٬", 6, { defaultCalendar: "solar-hijri", defaultDigits: "arabext" }),
  ps: c("dmy", 24, "٫", "٬", 6, { defaultCalendar: "solar-hijri", defaultDigits: "arabext" }),

  // Default non-Gregorian calendars
  th: c("dmy", 24, ".", ",", 0, { defaultCalendar: "buddhist" }),
  am: c("dmy", 12, ".", ",", 0, { defaultCalendar: "ethiopian" }),
  ti: c("dmy", 12, ".", ",", 0, { defaultCalendar: "ethiopian" }),
  om: c("dmy", 12, ".", ",", 0, { defaultCalendar: "ethiopian" }),
  ne: c("ymd", 12, ".", ",", 0, { defaultCalendar: "bikram-sambat", defaultDigits: "deva" }),

  // Default native digits + optional local calendars
  ar: c("dmy", 12, "٫", "٬", 6, { defaultCalendar: "gregorian", localCalendar: "islamic-umm-al-qura", defaultDigits: "arab" }),
  bn: c("dmy", 12, ".", ",", 0, { defaultDigits: "beng" }),
  my: c("dmy", 12, ".", ",", 0, { defaultDigits: "mymr" }),
  km: c("dmy", 24, ",", ".", 0, { defaultDigits: "khmr" }),
  lo: c("dmy", 24, ",", ".", 0, { defaultDigits: "laoo" }),

  // Default Gregorian + optional local calendars
  he: c("dmy", 24, ".", ",", 0, { defaultCalendar: "gregorian", localCalendar: "hebrew" }),
  "zh-Hant": c("ymd", 12, ".", ",", 0, { defaultCalendar: "gregorian", localCalendar: "minguo" }),
  ja: c("ymd", 24, ".", ",", 0, { defaultCalendar: "gregorian", localCalendar: "japanese" }),

  // East & Central Asian
  "zh-Hans": c("ymd", 24, ".", ",", 1),
  ko: c("ymd", 12, ".", ",", 0),
  mn: c("ymd", 24, ".", ",", 1),
  bo: c("ymd", 24, ".", ",", 1),
  ug: c("ymd", 24, ".", ",", 1),
  kk: c("dmy", 24, ",", "\u00A0", 1),
  ky: c("dmy", 24, ",", "\u00A0", 1),
  uz: c("dmy", 24, ",", "\u00A0", 1),
  tg: c("dmy", 24, ",", "\u00A0", 1),
  tk: c("dmy", 24, ",", "\u00A0", 1),

  // South & Southeast Asian
  hi: c("dmy", 12, ".", ",", 0),
  ur: c("dmy", 12, ".", ",", 0),
  mr: c("dmy", 12, ".", ",", 0),
  gu: c("dmy", 12, ".", ",", 0),
  "pa-Guru": c("dmy", 12, ".", ",", 0),
  "pa-Arab": c("dmy", 12, ".", ",", 0),
  ta: c("dmy", 12, ".", ",", 0),
  te: c("dmy", 12, ".", ",", 0),
  kn: c("dmy", 12, ".", ",", 0),
  ml: c("dmy", 12, ".", ",", 0),
  si: c("ymd", 24, ".", ",", 1),
  bal: c("dmy", 12, ".", ",", 0),
  vi: c("dmy", 24, ",", ".", 1),
  id: c("dmy", 24, ",", ".", 0),
  ms: c("dmy", 12, ".", ",", 1),
  jv: c("dmy", 24, ",", ".", 0),
  fil: c("mdy", 12, ".", ",", 0),

  // Middle Eastern & Turkic
  tr: c("dmy", 24, ",", ".", 1),
  "az-Latn": c("dmy", 24, ",", ".", 1),
  "az-Arab": c("dmy", 24, "٫", "٬", 6),
  ckb: c("dmy", 12, "٫", "٬", 6),
  kmr: c("dmy", 24, ",", ".", 1),

  // European
  es: c("dmy", 24, ",", ".", 1),
  fr: c("dmy", 24, ",", "\u00A0", 1),
  de: c("dmy", 24, ",", ".", 1),
  it: c("dmy", 24, ",", ".", 1),
  "pt-BR": c("dmy", 24, ",", ".", 0),
  "pt-PT": c("dmy", 24, ",", "\u00A0", 0),
  nl: c("dmy", 24, ",", ".", 1),
  sv: c("ymd", 24, ",", "\u00A0", 1),
  pl: c("dmy", 24, ",", "\u00A0", 1),
  cs: c("dmy", 24, ",", "\u00A0", 1),
  ro: c("dmy", 24, ",", ".", 1),
  el: c("dmy", 12, ",", ".", 1),
  ru: c("dmy", 24, ",", "\u00A0", 1),
  uk: c("dmy", 24, ",", "\u00A0", 1),
  be: c("dmy", 24, ",", "\u00A0", 1),

  // African
  sw: c("dmy", 24, ".", ",", 1),
  ha: c("dmy", 24, ".", ",", 1),
  yo: c("dmy", 24, ".", ",", 1),
  so: c("dmy", 12, ".", ",", 1),
};

export function getLocaleConventions(locale: AppLocale): LocaleConventions {
  return LOCALE_CONVENTIONS[locale] ?? LOCALE_CONVENTIONS.en;
}

export function resolveCalendarSystem(locale: AppLocale, pref: CalendarPreference): CalendarSystem {
  const conv = getLocaleConventions(locale);
  if (pref === "gregorian") return "gregorian";
  if (pref === "local") return conv.localCalendar;
  return conv.defaultCalendar;
}

export function resolveDigitSystem(locale: AppLocale, pref: DigitsPreference): DigitSystem {
  const conv = getLocaleConventions(locale);
  if (pref === "latin") return "latn";
  if (pref === "local") return conv.localDigits;
  return conv.defaultDigits;
}

export function localeHasLocalCalendar(locale: AppLocale): boolean {
  return getLocaleConventions(locale).localCalendar !== "gregorian";
}

export function localeHasLocalDigits(locale: AppLocale): boolean {
  return getLocaleConventions(locale).localDigits !== "latn";
}

export function toLocaleDigits(value: string | number, system: DigitSystem): string {
  const s = String(value);
  if (system === "latn") return s;
  const table = DIGIT_TABLES[system];
  return s.replace(/[0-9]/g, (d) => table[Number(d)] ?? d);
}

export function digitSampleForSystem(system: DigitSystem): string {
  const table = DIGIT_TABLES[system];
  return `${table[0]}–${table[9]}`;
}

export function formatNumberWithConventions(
  value: number,
  locale: AppLocale,
  digitsPref: DigitsPreference = "default",
): string {
  if (!Number.isFinite(value)) return String(value);
  const conv = getLocaleConventions(locale);
  const digitSystem = resolveDigitSystem(locale, digitsPref);
  const neg = value < 0;
  const absStr = Math.abs(value).toString();
  const [intPart, fracPart] = absStr.split(".");
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, conv.groupSeparator);
  const combined = fracPart !== undefined ? `${grouped}${conv.decimalSeparator}${fracPart}` : grouped;
  const signed = neg ? `-${combined}` : combined;
  return toLocaleDigits(signed, digitSystem);
}
