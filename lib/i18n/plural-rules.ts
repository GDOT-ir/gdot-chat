/**
 * Built-in CLDR cardinal plural rules for all 68 locales.
 * Guarantees deterministic plural selection even on Hermes builds lacking Intl.PluralRules for a locale.
 */
import type { AppLocale } from "./locales-meta";

export type PluralCategory = "zero" | "one" | "two" | "few" | "many" | "other";

const NO_PLURAL_LOCALES: ReadonlySet<AppLocale> = new Set([
  "az-Latn", "az-Arab", "bo", "id", "ja", "jv", "km", "ko", "lo", "ms", "my",
  "th", "tk", "tr", "ug", "uz", "vi", "yo", "zh-Hans", "zh-Hant", "kk", "ky", "mn",
]);

const ZERO_OR_ONE_LOCALES: ReadonlySet<AppLocale> = new Set([
  "am", "bn", "fa", "prs", "gu", "hi", "kn", "mr", "pa-Guru", "pa-Arab", "ti",
]);

const EAST_SLAVIC_LOCALES: ReadonlySet<AppLocale> = new Set(["ru", "uk", "be"]);

/**
 * CLDR cardinal plural categories required for each locale.
 * Locales with extra categories beyond .one/.other provide them in their locale source packs.
 */
export function requiredPluralCategories(locale: AppLocale): readonly PluralCategory[] {
  if (NO_PLURAL_LOCALES.has(locale)) return ["other"];
  if (locale === "ar") return ["zero", "one", "two", "few", "many", "other"];
  if (EAST_SLAVIC_LOCALES.has(locale) || locale === "pl") return ["one", "few", "many", "other"];
  if (locale === "cs" || locale === "ro") return ["one", "few", "other"];
  if (locale === "he") return ["one", "two", "other"];
  return ["one", "other"];
}

export function selectPluralCategory(count: number, locale: AppLocale): PluralCategory {
  const n = Math.abs(Math.trunc(count));
  if (NO_PLURAL_LOCALES.has(locale)) return "other";

  if (locale === "ar") {
    if (n === 0) return "zero";
    if (n === 1) return "one";
    if (n === 2) return "two";
    const mod100 = n % 100;
    if (mod100 >= 3 && mod100 <= 10) return "few";
    if (mod100 >= 11 && mod100 <= 99) return "many";
    return "other";
  }

  if (EAST_SLAVIC_LOCALES.has(locale)) {
    const mod10 = n % 10;
    const mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return "one";
    if (mod10 >= 2 && mod10 <= 4 && !(mod100 >= 12 && mod100 <= 14)) return "few";
    return "many";
  }

  if (locale === "pl") {
    if (n === 1) return "one";
    const mod10 = n % 10;
    const mod100 = n % 100;
    if (mod10 >= 2 && mod10 <= 4 && !(mod100 >= 12 && mod100 <= 14)) return "few";
    return "many";
  }

  if (locale === "cs") {
    if (n === 1) return "one";
    if (n >= 2 && n <= 4) return "few";
    return "other";
  }

  if (locale === "he") {
    if (n === 1) return "one";
    if (n === 2) return "two";
    return "other";
  }

  if (locale === "ro") {
    if (n === 1) return "one";
    if (n === 0 || (n % 100 >= 1 && n % 100 <= 19)) return "few";
    return "other";
  }

  if (locale === "fr" || locale === "pt-BR" || locale === "fil") {
    return n === 0 || n === 1 ? "one" : "other";
  }

  if (ZERO_OR_ONE_LOCALES.has(locale)) {
    return n === 0 || n === 1 ? "one" : "other";
  }

  // Standard Germanic / Romance / Turkic-etc. one (n === 1) vs other
  return n === 1 ? "one" : "other";
}
