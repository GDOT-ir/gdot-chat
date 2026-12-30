/**
 * Typed i18n helper for GDOT-chat (Option C: own lightweight module, no i18n deps).
 * - Source of truth: locales/en.ts
 * - Type-safe keys and {placeholder} checking at compile time
 * - Plurals via Intl.PluralRules (with safe fallback)
 * - RTL synchronization via I18nManager + Unicode LTR isolation helper
 */
import * as Localization from "expo-localization";
import { useEffect, useState } from "react";
import { I18nManager } from "react-native";

import { EN_MESSAGES, type MessageKey } from "@/locales/en";
import { FA_MESSAGES } from "@/locales/fa";
import { toPersianDigits } from "./jalali";

export type { MessageKey };
export type AppLocale = "en" | "fa";
export type LanguagePreference = "system" | AppLocale;

/** Extract "{placeholder}" names from a string literal type. */
type ExtractPlaceholders<S extends string> =
  S extends `${string}{${infer P}}${infer Rest}`
    ? P | ExtractPlaceholders<Rest>
    : never;

export type ParamsFor<K extends MessageKey> =
  ExtractPlaceholders<(typeof EN_MESSAGES)[K]> extends never
    ? undefined
    : Record<ExtractPlaceholders<(typeof EN_MESSAGES)[K]>, string | number>;

const CATALOGS: Record<AppLocale, Partial<Record<MessageKey, string>>> = {
  en: EN_MESSAGES,
  fa: FA_MESSAGES,
};

let activeLocale: AppLocale = "en";
const listeners = new Set<() => void>();

export function resolveDeviceLocale(): AppLocale {
  try {
    const locales = Localization.getLocales?.();
    const first = Array.isArray(locales) ? locales[0] : undefined;
    const code = (first?.languageCode ?? "").toLowerCase();
    if (code === "fa") return "fa";
  } catch {
    // Non-native test or web fallback.
  }
  return "en";
}

export function resolveLocale(pref: LanguagePreference): AppLocale {
  return pref === "system" ? resolveDeviceLocale() : pref;
}

export function getActiveLocale(): AppLocale {
  return activeLocale;
}

export function isRtlLocale(locale: AppLocale = activeLocale): boolean {
  return locale === "fa";
}

export function setActiveLocale(locale: AppLocale): void {
  if (activeLocale === locale) return;
  activeLocale = locale;
  for (const listener of listeners) listener();
}

export function syncRtlDirection(locale: AppLocale): { needsRestart: boolean } {
  const rtl = isRtlLocale(locale);
  const needsRestart = I18nManager.isRTL !== rtl;
  try {
    I18nManager.allowRTL(rtl);
    I18nManager.forceRTL(rtl);
  } catch {
    // Ignore in headless test environments.
  }
  return { needsRestart };
}

export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** React hook that re-renders when the active locale changes. */
export function useI18n() {
  const [locale, setLocale] = useState<AppLocale>(activeLocale);
  useEffect(() => subscribeLocale(() => setLocale(activeLocale)), []);
  return {
    locale,
    isRtl: isRtlLocale(locale),
    t,
    tPlural,
  };
}

function interpolate(
  template: string,
  params: Record<string, string | number> | undefined,
  locale: AppLocale,
): string {
  if (!params) return template;
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name: string) => {
    if (!Object.prototype.hasOwnProperty.call(params, name)) return match;
    const val = params[name];
    const raw = String(val);
    if (locale === "fa") {
      if (typeof val === "number") return toPersianDigits(val);
      if (!raw.startsWith("\u2066") && !/^(?:https?:|gdotchat:|gdot-s1-|sha256\/|@)/.test(raw)) {
        return toPersianDigits(raw);
      }
    }
    return raw;
  });
}

function selectPlural(count: number, locale: AppLocale): "one" | "other" {
  try {
    if (typeof Intl !== "undefined" && typeof Intl.PluralRules === "function") {
      return new Intl.PluralRules(locale).select(count) === "one" ? "one" : "other";
    }
  } catch {
    // Fallback below.
  }
  return count === 1 ? "one" : "other";
}

/** Translate a message key with compile-time key and placeholder checking. */
export function t<K extends MessageKey>(
  ...args: ParamsFor<K> extends undefined ? [key: K] : [key: K, params: ParamsFor<K>]
): string {
  const [key, params] = args;
  const template = CATALOGS[activeLocale]?.[key] ?? EN_MESSAGES[key];
  return interpolate(template, params as Record<string, string | number> | undefined, activeLocale);
}

/** Plural-aware translation using Intl.PluralRules (with safe fallback). */
export function tPlural(
  count: number,
  forms: { one: MessageKey; other: MessageKey },
  params?: Record<string, string | number>,
  locale: AppLocale = activeLocale,
): string {
  const hasLocalized =
    CATALOGS[locale]?.[forms.one] !== undefined && CATALOGS[locale]?.[forms.other] !== undefined;
  const effectiveLocale: AppLocale = hasLocalized ? locale : "en";
  const category = selectPlural(count, effectiveLocale);
  const key = category === "one" ? forms.one : forms.other;
  const template = CATALOGS[effectiveLocale]?.[key] ?? EN_MESSAGES[key];
  return interpolate(template, { count, ...params }, locale);
}

/**
 * Wrap LTR-only tokens (usernames, @server, URLs, security codes, safety numbers)
 * in Unicode Left-to-Right Isolate (U+2066 .. U+2069) so they stay readable inside RTL text.
 */
export function ltrIsolate(text: string, locale: AppLocale = activeLocale): string {
  return isRtlLocale(locale) ? `\u2066${text}\u2069` : text;
}

export function getVazirmatnFontFamily(weight?: string | number): string {
  const w = String(weight ?? "400");
  if (w === "bold" || w === "700" || w === "800" || w === "900") return "Vazirmatn-Bold";
  if (w === "600") return "Vazirmatn-Bold";
  if (w === "500") return "Vazirmatn-Regular";
  return "Vazirmatn-Regular";
}
