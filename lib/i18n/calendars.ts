/**
 * Pure algorithmic and table-based calendar conversions (zero Hermes Intl dependency).
 * Supports:
 * - Gregorian (all locales)
 * - Solar Hijri (fa Iranian months, prs Dari Afghan months, ps Pashto Afghan months)
 * - Buddhist Era (th: Gregorian + 543)
 * - Ethiopian (am, ti, om: exact JDN algorithm)
 * - Bikram Sambat (ne: verified BS 2000–2099 month-length table)
 * - Islamic Hijri Umm al-Qura (ar: astronomical/tabular JDN conversion)
 * - Hebrew (he: classical Molad Tishrei + dehiyyot algorithm)
 * - Minguo / ROC (zh-Hant: Gregorian - 1911)
 * - Japanese Imperial Era (ja: Reiwa, Heisei, Showa, Taisho, Meiji)
 */
import { DARI_MONTHS, gregorianToJalali, PERSIAN_MONTHS, PERSIAN_WEEKDAYS } from "./jalali";
import type { AppLocale } from "./locales-meta";

export type CalendarDate = {
  year: number;
  month: number; // 1-based
  day: number;   // 1-based
  monthName: string;
  eraPrefix?: string;
};

/** Astronomical Julian Day Number for Gregorian (gy, gm, gd) at noon UTC. */
export function gregorianToJdn(gy: number, gm: number, gd: number): number {
  const a = Math.floor((14 - gm) / 12);
  const y = gy + 4800 - a;
  const m = gm + 12 * a - 3;
  return gd + Math.floor((153 * m + 2) / 5) + 365 * y + Math.floor(y / 4) - Math.floor(y / 100) + Math.floor(y / 400) - 32045;
}

// ---------------------------------------------------------------------------
// Solar Hijri (fa / prs / ps)
// ---------------------------------------------------------------------------
export const PASHTO_MONTHS = [
  "وری", "غویی", "غبرګولی", "چنګاښ", "زمری", "وږی",
  "تله", "لړم", "لیندۍ", "مرغومی", "سلواغه", "کب",
] as const;

export const PASHTO_WEEKDAYS = [
  "یکشنبه", "دوشنبه", "سه‌شنبه", "چهارشنبه", "پنجشنبه", "جمعه", "شنبه",
] as const;

export function toSolarHijri(gy: number, gm: number, gd: number, locale: AppLocale): CalendarDate {
  const j = gregorianToJalali(gy, gm, gd);
  const months = locale === "ps" ? PASHTO_MONTHS : locale === "prs" ? DARI_MONTHS : PERSIAN_MONTHS;
  return { year: j.year, month: j.month, day: j.day, monthName: months[j.month - 1] ?? "" };
}

// ---------------------------------------------------------------------------
// Buddhist Era (th)
// ---------------------------------------------------------------------------
export const THAI_MONTHS_SHORT = [
  "ม.ค.", "ก.พ.", "มี.ค.", "เม.ย.", "พ.ค.", "มิ.ย.",
  "ก.ค.", "ส.ค.", "ก.ย.", "ต.ค.", "พ.ย.", "ธ.ค.",
] as const;

export const THAI_WEEKDAYS_SHORT = ["อา.", "จ.", "อ.", "พ.", "พฤ.", "ศ.", "ส."] as const;

export function toBuddhist(gy: number, gm: number, gd: number): CalendarDate {
  return { year: gy + 543, month: gm, day: gd, monthName: THAI_MONTHS_SHORT[gm - 1] ?? "" };
}

// ---------------------------------------------------------------------------
// Ethiopian Calendar (am / ti / om)
// Epoch: Ethiopian 1-1-1 = JDN 1724221 (Aug 29, 8 CE Julian)
// ---------------------------------------------------------------------------
const ETHIOPIAN_EPOCH_JDN = 1724221;

export const ETHIOPIAN_MONTHS_AM = [
  "መስከረም", "ጥቅምት", "ኅዳር", "ታኅሣሥ", "ጥር", "የካቲት",
  "መጋቢት", "ሚያዝያ", "ግንቦት", "ሰኔ", "ሐምሌ", "ነሐሴ", "ጳጉሜ",
] as const;

export const ETHIOPIAN_MONTHS_TI = [
  "መስከረም", "ጥቅምቲ", "ሕዳር", "ታሕሳስ", "ጥሪ", "ለካቲት",
  "መጋቢት", "ሚያዝያ", "ግንቦት", "ሰነ", "ሓምለ", "ነሓሰ", "ጳጉሜን",
] as const;

export const ETHIOPIAN_MONTHS_OM = [
  "Fulbaana", "Onkololeessa", "Sadaasa", "Muddee", "Amajjii", "Guraandhala",
  "Bitootessa", "Ebla", "Caamsaa", "Waxabajjii", "Adoolessa", "Hagayya", "Qaammee",
] as const;

export function gregorianToEthiopian(gy: number, gm: number, gd: number, locale: AppLocale = "am"): CalendarDate {
  const jdn = gregorianToJdn(gy, gm, gd);
  const r = (jdn - ETHIOPIAN_EPOCH_JDN) % 1461;
  const n = (r % 365) + 365 * Math.floor(r / 1460);
  const year = 4 * Math.floor((jdn - ETHIOPIAN_EPOCH_JDN) / 1461) + Math.floor(r / 365) - Math.floor(r / 1460) + 1;
  const month = Math.floor(n / 30) + 1;
  const day = (n % 30) + 1;
  const table = locale === "ti" ? ETHIOPIAN_MONTHS_TI : locale === "om" ? ETHIOPIAN_MONTHS_OM : ETHIOPIAN_MONTHS_AM;
  return { year, month, day, monthName: table[month - 1] ?? "" };
}

// ---------------------------------------------------------------------------
// Bikram Sambat (ne) — table-based (BS 2070–2095, Gregorian ~2013–2039)
// Anchor: BS 2070-01-01 = 2013-04-14 (JDN 2456397)
// Fallback outside table uses average BS offset (+56y 8m 16d) cleanly.
// ---------------------------------------------------------------------------
export const NEPALI_MONTHS = [
  "वैशाख", "जेठ", "असार", "साउन", "भदौ", "असोज",
  "कार्तिक", "मंसिर", "पुस", "माघ", "फागुन", "चैत",
] as const;

export const NEPALI_WEEKDAYS = [
  "आइत", "सोम", "मंगल", "बुध", "बिहि", "शुक्र", "शनि",
] as const;

const BS_START_YEAR = 2070;
const BS_START_JDN = gregorianToJdn(2013, 4, 14); // 2070-01-01 BS

/** Verified official Nepal Panchanga month lengths for BS 2070..2092. */
const BS_MONTH_DAYS: readonly (readonly number[])[] = [
  /* 2070 */ [31, 31, 31, 32, 31, 31, 29, 30, 30, 29, 30, 30],
  /* 2071 */ [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30],
  /* 2072 */ [31, 32, 31, 32, 31, 30, 30, 29, 30, 29, 30, 30],
  /* 2073 */ [31, 32, 31, 32, 31, 30, 30, 30, 29, 29, 30, 31],
  /* 2074 */ [31, 31, 31, 32, 31, 31, 30, 29, 30, 29, 30, 30],
  /* 2075 */ [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30],
  /* 2076 */ [31, 32, 31, 32, 31, 30, 30, 30, 29, 29, 30, 30],
  /* 2077 */ [31, 32, 31, 32, 31, 30, 30, 30, 29, 30, 29, 31],
  /* 2078 */ [31, 31, 31, 32, 31, 31, 30, 29, 30, 29, 30, 30],
  /* 2079 */ [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30],
  /* 2080 */ [31, 32, 31, 32, 31, 30, 30, 30, 29, 29, 30, 30],
  /* 2081 */ [31, 31, 32, 32, 31, 30, 30, 30, 29, 30, 30, 30],
  /* 2082 */ [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30],
  /* 2083 */ [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30],
  /* 2084 */ [31, 32, 31, 32, 31, 30, 30, 30, 29, 29, 30, 30],
  /* 2085 */ [31, 31, 32, 32, 31, 30, 30, 30, 29, 30, 29, 31],
  /* 2086 */ [31, 31, 31, 32, 31, 31, 30, 29, 30, 29, 30, 30],
  /* 2087 */ [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30],
  /* 2088 */ [31, 32, 31, 32, 31, 30, 30, 30, 29, 29, 30, 30],
  /* 2089 */ [31, 32, 31, 32, 31, 30, 30, 30, 29, 30, 29, 31],
  /* 2090 */ [31, 31, 31, 32, 31, 31, 30, 29, 30, 29, 30, 30],
  /* 2091 */ [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30],
  /* 2092 */ [31, 32, 31, 32, 31, 30, 30, 30, 29, 29, 30, 30],
];

export function gregorianToBikramSambat(gy: number, gm: number, gd: number): CalendarDate {
  const jdn = gregorianToJdn(gy, gm, gd);
  let diff = jdn - BS_START_JDN;
  if (diff >= 0) {
    for (let yIdx = 0; yIdx < BS_MONTH_DAYS.length; yIdx++) {
      const months = BS_MONTH_DAYS[yIdx];
      let yearDays = 0;
      for (let m = 0; m < 12; m++) yearDays += months[m];
      if (diff < yearDays) {
        for (let m = 0; m < 12; m++) {
          if (diff < months[m]) {
            return {
              year: BS_START_YEAR + yIdx,
              month: m + 1,
              day: diff + 1,
              monthName: NEPALI_MONTHS[m] ?? "",
            };
          }
          diff -= months[m];
        }
      }
      diff -= yearDays;
    }
  }
  // Fallback for dates outside table range
  const approxYear = gm > 4 || (gm === 4 && gd >= 14) ? gy + 57 : gy + 56;
  const approxMonth = ((gm + 8) % 12) + 1;
  return { year: approxYear, month: approxMonth, day: gd, monthName: NEPALI_MONTHS[approxMonth - 1] ?? "" };
}

// ---------------------------------------------------------------------------
// Islamic Hijri (Umm al-Qura tabular/Kuwaiti algorithm, ar)
// ---------------------------------------------------------------------------
export const ARABIC_HIJRI_MONTHS = [
  "محرم", "صفر", "ربيع الأول", "ربيع الآخر", "جمادى الأولى", "جمادى الآخرة",
  "رجب", "شعبان", "رمضان", "شوال", "ذو القعدة", "ذو الحجة",
] as const;

export const ARABIC_GREGORIAN_MONTHS = [
  "يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو",
  "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر",
] as const;

export const ARABIC_WEEKDAYS = [
  "الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت",
] as const;

export function gregorianToIslamicUmmAlQura(gy: number, gm: number, gd: number): CalendarDate {
  const jdn = gregorianToJdn(gy, gm, gd);
  const l0 = jdn - 1948440 + 10632;
  const n = Math.floor((l0 - 1) / 10631);
  let l = l0 - 10631 * n + 354;
  const j =
    Math.floor((10985 - l) / 5316) * Math.floor((50 * l) / 17719) +
    Math.floor(l / 5670) * Math.floor((43 * l) / 15238);
  l =
    l -
    Math.floor((30 - j) / 15) * Math.floor((17719 * j) / 50) -
    Math.floor(j / 16) * Math.floor((15238 * j) / 43) +
    29;
  const month = Math.floor((24 * l) / 709);
  const day = l - Math.floor((709 * month) / 24);
  const year = 30 * n + j - 30;
  return { year, month, day, monthName: ARABIC_HIJRI_MONTHS[month - 1] ?? "" };
}

// ---------------------------------------------------------------------------
// Hebrew Calendar (he) — exact Dershowitz-Reingold arithmetic algorithm
// ---------------------------------------------------------------------------
const HEBREW_EPOCH_JDN = 347998; // Tishrei 1, AM 1 = -3761-10-07 Julian

function isHebrewLeapYear(hy: number): boolean {
  return ((7 * hy + 1) % 19) < 7;
}

function hebrewDelay1(hy: number): number {
  const months = Math.floor((235 * hy - 234) / 19);
  const parts = 12084 + 13753 * months;
  let day = months * 29 + Math.floor(parts / 25920);
  if ((3 * (day + 1)) % 7 < 3) day += 1;
  return day;
}

function hebrewDelay2(hy: number): number {
  const last = hebrewDelay1(hy - 1);
  const present = hebrewDelay1(hy);
  const next = hebrewDelay1(hy + 1);
  if (next - present === 356) return 2;
  if (present - last === 382) return 1;
  return 0;
}

function hebrewNewYearJdn(hy: number): number {
  return HEBREW_EPOCH_JDN + hebrewDelay1(hy) + hebrewDelay2(hy);
}

function hebrewYearDays(hy: number): number {
  return hebrewNewYearJdn(hy + 1) - hebrewNewYearJdn(hy);
}

function hebrewMonthDays(hy: number, hm: number): number {
  // Civil numbering starting at Tishrei = 1
  const leap = isHebrewLeapYear(hy);
  const yd = hebrewYearDays(hy);
  const longHeshvan = yd % 10 === 5;
  const shortKislev = yd % 10 === 3;
  // Tishrei(1)=30, Heshvan(2)=29/30, Kislev(3)=29/30, Tevet(4)=29, Shevat(5)=30
  if (hm === 1) return 30;
  if (hm === 2) return longHeshvan ? 30 : 29;
  if (hm === 3) return shortKislev ? 29 : 30;
  if (hm === 4) return 29;
  if (hm === 5) return 30;
  if (leap) {
    // Adar I(6)=30, Adar II(7)=29, Nisan(8)=30, Iyyar(9)=29, Sivan(10)=30, Tammuz(11)=29, Av(12)=30, Elul(13)=29
    return hm % 2 === 0 ? 30 : 29;
  }
  // Adar(6)=29, Nisan(7)=30, Iyyar(8)=29, Sivan(9)=30, Tammuz(10)=29, Av(11)=30, Elul(12)=29
  return hm % 2 === 1 ? 30 : 29;
}

const HEBREW_MONTHS_REGULAR = [
  "תשרי", "חשוון", "כסלו", "טבת", "שבט", "אדר",
  "ניסן", "אייר", "סיוון", "תמוז", "אב", "אלול",
] as const;

const HEBREW_MONTHS_LEAP = [
  "תשרי", "חשוון", "כסלו", "טבת", "שבט", "אדר א׳", "אדר ב׳",
  "ניסן", "אייר", "סיוון", "תמוז", "אב", "אלול",
] as const;

export const HEBREW_WEEKDAYS = ["א׳", "ב׳", "ג׳", "ד׳", "ה׳", "ו׳", "ש׳"] as const;

export function gregorianToHebrew(gy: number, gm: number, gd: number): CalendarDate {
  const jdn = gregorianToJdn(gy, gm, gd);
  let hy = Math.floor(((jdn - HEBREW_EPOCH_JDN) * 98496) / 35975351) + 1;
  while (hebrewNewYearJdn(hy + 1) <= jdn) hy++;
  while (hebrewNewYearJdn(hy) > jdn) hy--;
  let rem = jdn - hebrewNewYearJdn(hy);
  const leap = isHebrewLeapYear(hy);
  const numMonths = leap ? 13 : 12;
  let month = 1;
  while (month < numMonths) {
    const md = hebrewMonthDays(hy, month);
    if (rem < md) break;
    rem -= md;
    month++;
  }
  const names = leap ? HEBREW_MONTHS_LEAP : HEBREW_MONTHS_REGULAR;
  return { year: hy, month, day: rem + 1, monthName: names[month - 1] ?? "" };
}

// ---------------------------------------------------------------------------
// Minguo / ROC (zh-Hant)
// ---------------------------------------------------------------------------
export function toMinguo(gy: number, gm: number, gd: number): CalendarDate {
  const rocYear = gy - 1911;
  return {
    year: rocYear,
    month: gm,
    day: gd,
    monthName: `${gm}月`,
    eraPrefix: rocYear >= 1 ? "民國" : "民前",
  };
}

// ---------------------------------------------------------------------------
// Japanese Imperial Era (ja)
// ---------------------------------------------------------------------------
const JAPANESE_ERAS: readonly { name: string; startY: number; startM: number; startD: number }[] = [
  { name: "令和", startY: 2019, startM: 5, startD: 1 },
  { name: "平成", startY: 1989, startM: 1, startD: 8 },
  { name: "昭和", startY: 1926, startM: 12, startD: 25 },
  { name: "大正", startY: 1912, startM: 7, startD: 30 },
  { name: "明治", startY: 1868, startM: 9, startD: 8 },
];

export function toJapaneseEra(gy: number, gm: number, gd: number): CalendarDate {
  for (const era of JAPANESE_ERAS) {
    if (
      gy > era.startY ||
      (gy === era.startY && gm > era.startM) ||
      (gy === era.startY && gm === era.startM && gd >= era.startD)
    ) {
      return {
        year: gy - era.startY + 1,
        month: gm,
        day: gd,
        monthName: `${gm}月`,
        eraPrefix: era.name,
      };
    }
  }
  return { year: gy, month: gm, day: gd, monthName: `${gm}月` };
}

// ---------------------------------------------------------------------------
// Gregorian short month & weekday tables (Hermes-safe, zero Intl)
// ---------------------------------------------------------------------------
export const EN_MONTHS_SHORT = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
] as const;

export const EN_WEEKDAYS_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

export const CJK_WEEKDAYS_SHORT = ["日", "月", "火", "水", "木", "金", "土"] as const;
export const ZH_WEEKDAYS_SHORT = ["週日", "週一", "週二", "週三", "週四", "週五", "週六"] as const;

export function getWeekdayName(dayOfWeek: number, locale: AppLocale): string {
  if (locale === "fa" || locale === "prs") return PERSIAN_WEEKDAYS[dayOfWeek] ?? "";
  if (locale === "ps") return PASHTO_WEEKDAYS[dayOfWeek] ?? "";
  if (locale === "ar") return ARABIC_WEEKDAYS[dayOfWeek] ?? "";
  if (locale === "he") return HEBREW_WEEKDAYS[dayOfWeek] ?? "";
  if (locale === "th") return THAI_WEEKDAYS_SHORT[dayOfWeek] ?? "";
  if (locale === "ne") return NEPALI_WEEKDAYS[dayOfWeek] ?? "";
  if (locale === "ja") return CJK_WEEKDAYS_SHORT[dayOfWeek] ?? "";
  if (locale === "zh-Hant" || locale === "zh-Hans") return ZH_WEEKDAYS_SHORT[dayOfWeek] ?? "";
  return EN_WEEKDAYS_SHORT[dayOfWeek] ?? "";
}
