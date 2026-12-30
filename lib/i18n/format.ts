/**
 * Locale-aware number, date, time, and size formatters.
 * Decisions (2026-12-30):
 * - Persian mode: Persian digits everywhere, Solar Hijri calendar, 24-hour time,
 *   translated size units (بایت / کیلوبایت / مگابایت / گیگابایت / ترابایت).
 * - English mode: Latin digits, Gregorian calendar, locale time, B/KB/MB/GB/TB.
 */
import { dateToJalali, PERSIAN_MONTHS, PERSIAN_WEEKDAYS, toPersianDigits } from "./jalali";
import type { AppLocale } from "./index";

export function formatNumber(n: number, locale: AppLocale): string {
  if (locale === "fa") {
    return toPersianDigits(n);
  }
  return String(n);
}

/** Format HH:MM in 24-hour time (Persian digits) for fa, or platform locale time for en. */
export function formatTime(ms: number, locale: AppLocale): string {
  const d = new Date(ms);
  if (locale === "fa") {
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return toPersianDigits(hh + ":" + mm);
  }
  return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

/** Format a date as Solar Hijri ("۹ دی ۱۴۰۵" or "۹ دی") in fa, or Gregorian in en. */
export function formatDate(
  ms: number,
  locale: AppLocale,
  opts: { includeYear?: boolean; includeWeekday?: boolean } = {},
): string {
  const d = new Date(ms);
  const { includeYear = true, includeWeekday = false } = opts;
  if (locale === "fa") {
    const j = dateToJalali(d);
    const month = PERSIAN_MONTHS[j.month - 1] ?? "";
    const core = includeYear
      ? toPersianDigits(j.day) + " " + month + " " + toPersianDigits(j.year)
      : toPersianDigits(j.day) + " " + month;
    if (includeWeekday) {
      const wd = PERSIAN_WEEKDAYS[d.getDay()] ?? "";
      return wd + "، " + core;
    }
    return core;
  }
  return d.toLocaleDateString(undefined, {
    ...(includeWeekday ? { weekday: "short" as const } : {}),
    ...(includeYear ? { year: "numeric" as const } : {}),
    month: "short",
    day: "numeric",
  });
}

/** Format weekday name ("سه‌شنبه" in fa, "Tue" in en). */
export function formatWeekday(ms: number, locale: AppLocale): string {
  const d = new Date(ms);
  if (locale === "fa") {
    return PERSIAN_WEEKDAYS[d.getDay()] ?? "";
  }
  return d.toLocaleDateString(undefined, { weekday: "short" });
}

/** Format full date + time ("سه‌شنبه، ۹ دی، ۱۶:۰۵" in fa, "Tue, 30 Dec, 16:05" in en). */
export function formatDateTime(
  ms: number,
  locale: AppLocale,
  opts: { includeYear?: boolean; includeWeekday?: boolean } = { includeYear: false, includeWeekday: true },
): string {
  const d = new Date(ms);
  if (locale === "fa") {
    return formatDate(ms, "fa", opts) + "، " + formatTime(ms, "fa");
  }
  return d.toLocaleString(undefined, {
    ...(opts.includeWeekday ? { weekday: "short" as const } : {}),
    ...(opts.includeYear ? { year: "numeric" as const } : {}),
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

const EN_SIZE_UNITS = ["B", "KB", "MB", "GB", "TB"] as const;
const FA_SIZE_UNITS = ["بایت", "کیلوبایت", "مگابایت", "گیگابایت", "ترابایت"] as const;

export function formatBytesLocale(bytes: number | null | undefined, locale: AppLocale): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "";
  const units = locale === "fa" ? FA_SIZE_UNITS : EN_SIZE_UNITS;
  if (bytes < 1024) {
    const n = String(Math.round(bytes));
    return (locale === "fa" ? toPersianDigits(n) : n) + " " + units[0];
  }
  let v = bytes / 1024;
  let i = 1;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  const s = v < 10 ? v.toFixed(1).replace(/\.0$/, "") : String(Math.round(v));
  return (locale === "fa" ? toPersianDigits(s) : s) + " " + units[i];
}
