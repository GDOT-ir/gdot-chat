/**
 * Metadata for all 68 supported GDOT Chat locales (en, fa, + 66 additional languages),
 * RTL flags, Vazirmatn Arabic-script font eligibility, byte units, and device-locale mapping.
 */

export const ALL_LOCALE_CODES = [
  "en", "fa",
  "ar", "tr", "az-Latn", "az-Arab", "ru", "ckb", "kmr", "zh-Hans", "zh-Hant",
  "fr", "es", "pt-BR", "pt-PT", "it", "de", "prs", "ps", "ur", "uk", "hi",
  "id", "ja", "ko", "he", "bn", "vi", "tg", "pl", "nl", "th", "sw", "fil",
  "ms", "ta", "te", "mr", "my", "ug", "bo", "am", "ti", "tk", "uz", "kk",
  "ky", "be", "km", "lo", "bal", "so", "si", "ne", "pa-Guru", "pa-Arab",
  "gu", "ha", "om", "mn", "jv", "yo", "kn", "ml", "ro", "el", "cs", "sv",
] as const;

export type AppLocale = (typeof ALL_LOCALE_CODES)[number];
export type PackLocale = Exclude<AppLocale, "en">;
export type LanguagePreference = "system" | AppLocale;

export interface LocaleMeta {
  readonly code: AppLocale;
  readonly nativeName: string;
  readonly englishName: string;
  readonly rtl: boolean;
  readonly useVazirmatn: boolean;
  readonly byteUnits: readonly [string, string, string, string, string];
}

const EN_UNITS: readonly [string, string, string, string, string] = ["B", "KB", "MB", "GB", "TB"];
const FA_UNITS: readonly [string, string, string, string, string] = ["بایت", "کیلوبایت", "مگابایت", "گیگابایت", "ترابایت"];
const AR_UNITS: readonly [string, string, string, string, string] = ["بايت", "كيلوبايت", "ميجابايت", "جيجابايت", "تيرابايت"];
const RU_UNITS: readonly [string, string, string, string, string] = ["Б", "КБ", "МБ", "ГБ", "ТБ"];
const FR_UNITS: readonly [string, string, string, string, string] = ["o", "Ko", "Mo", "Go", "To"];

export const LOCALE_META_LIST: readonly LocaleMeta[] = [
  { code: "en", nativeName: "English", englishName: "English", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "fa", nativeName: "فارسی", englishName: "Persian", rtl: true, useVazirmatn: true, byteUnits: FA_UNITS },
  { code: "ar", nativeName: "العربية", englishName: "Arabic", rtl: true, useVazirmatn: true, byteUnits: AR_UNITS },
  { code: "tr", nativeName: "Türkçe", englishName: "Turkish", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "az-Latn", nativeName: "Azərbaycanca", englishName: "Azerbaijani (Latin)", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "az-Arab", nativeName: "آذربایجانجا", englishName: "Azerbaijani (Arabic)", rtl: true, useVazirmatn: true, byteUnits: FA_UNITS },
  { code: "ru", nativeName: "Русский", englishName: "Russian", rtl: false, useVazirmatn: false, byteUnits: RU_UNITS },
  { code: "ckb", nativeName: "کوردیی ناوەندی", englishName: "Kurdish (Sorani)", rtl: true, useVazirmatn: true, byteUnits: FA_UNITS },
  { code: "kmr", nativeName: "Kurdî (Kurmancî)", englishName: "Kurdish (Kurmanji)", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "zh-Hans", nativeName: "简体中文", englishName: "Chinese (Simplified)", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "zh-Hant", nativeName: "繁體中文", englishName: "Chinese (Traditional)", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "fr", nativeName: "Français", englishName: "French", rtl: false, useVazirmatn: false, byteUnits: FR_UNITS },
  { code: "es", nativeName: "Español", englishName: "Spanish", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "pt-BR", nativeName: "Português (Brasil)", englishName: "Portuguese (Brazil)", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "pt-PT", nativeName: "Português (Portugal)", englishName: "Portuguese (Portugal)", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "it", nativeName: "Italiano", englishName: "Italian", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "de", nativeName: "Deutsch", englishName: "German", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "prs", nativeName: "دری", englishName: "Dari", rtl: true, useVazirmatn: true, byteUnits: FA_UNITS },
  { code: "ps", nativeName: "پښتو", englishName: "Pashto", rtl: true, useVazirmatn: true, byteUnits: FA_UNITS },
  { code: "ur", nativeName: "اردو", englishName: "Urdu", rtl: true, useVazirmatn: true, byteUnits: ["بائٹ", "کلوبائٹ", "میگابائٹ", "گیگابائٹ", "ٹیرابائٹ"] },
  { code: "uk", nativeName: "Українська", englishName: "Ukrainian", rtl: false, useVazirmatn: false, byteUnits: RU_UNITS },
  { code: "hi", nativeName: "हिन्दी", englishName: "Hindi", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "id", nativeName: "Bahasa Indonesia", englishName: "Indonesian", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "ja", nativeName: "日本語", englishName: "Japanese", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "ko", nativeName: "한국어", englishName: "Korean", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "he", nativeName: "עברית", englishName: "Hebrew", rtl: true, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "bn", nativeName: "বাংলা", englishName: "Bengali", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "vi", nativeName: "Tiếng Việt", englishName: "Vietnamese", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "tg", nativeName: "Тоҷикӣ", englishName: "Tajik", rtl: false, useVazirmatn: false, byteUnits: RU_UNITS },
  { code: "pl", nativeName: "Polski", englishName: "Polish", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "nl", nativeName: "Nederlands", englishName: "Dutch", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "th", nativeName: "ไทย", englishName: "Thai", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "sw", nativeName: "Kiswahili", englishName: "Swahili", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "fil", nativeName: "Filipino", englishName: "Filipino", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "ms", nativeName: "Bahasa Melayu", englishName: "Malay", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "ta", nativeName: "தமிழ்", englishName: "Tamil", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "te", nativeName: "తెలుగు", englishName: "Telugu", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "mr", nativeName: "मराठी", englishName: "Marathi", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "my", nativeName: "မြန်မာ", englishName: "Burmese", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "ug", nativeName: "ئۇيغۇرچە", englishName: "Uyghur", rtl: true, useVazirmatn: true, byteUnits: EN_UNITS },
  { code: "bo", nativeName: "བོད་ཡིག", englishName: "Tibetan", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "am", nativeName: "አማርኛ", englishName: "Amharic", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "ti", nativeName: "ትግርኛ", englishName: "Tigrinya", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "tk", nativeName: "Türkmençe", englishName: "Turkmen", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "uz", nativeName: "Oʻzbekcha", englishName: "Uzbek (Latin)", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "kk", nativeName: "Қазақша", englishName: "Kazakh", rtl: false, useVazirmatn: false, byteUnits: RU_UNITS },
  { code: "ky", nativeName: "Кыргызча", englishName: "Kyrgyz", rtl: false, useVazirmatn: false, byteUnits: RU_UNITS },
  { code: "be", nativeName: "Беларуская", englishName: "Belarusian", rtl: false, useVazirmatn: false, byteUnits: RU_UNITS },
  { code: "km", nativeName: "ខ្មែរ", englishName: "Khmer", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "lo", nativeName: "ລາວ", englishName: "Lao", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "bal", nativeName: "بلوچی", englishName: "Balochi", rtl: true, useVazirmatn: true, byteUnits: FA_UNITS },
  { code: "so", nativeName: "Soomaali", englishName: "Somali", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "si", nativeName: "සිංහල", englishName: "Sinhala", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "ne", nativeName: "नेपाली", englishName: "Nepali", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "pa-Guru", nativeName: "ਪੰਜਾਬੀ", englishName: "Punjabi (Gurmukhi)", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "pa-Arab", nativeName: "پنجابی (شاہ مکھی)", englishName: "Punjabi (Shahmukhi)", rtl: true, useVazirmatn: true, byteUnits: FA_UNITS },
  { code: "gu", nativeName: "ગુજરાતી", englishName: "Gujarati", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "ha", nativeName: "Hausa", englishName: "Hausa", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "om", nativeName: "Afaan Oromoo", englishName: "Oromo", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "mn", nativeName: "Монгол", englishName: "Mongolian", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "jv", nativeName: "Basa Jawa", englishName: "Javanese", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "yo", nativeName: "Yorùbá", englishName: "Yoruba", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "kn", nativeName: "ಕನ್ನಡ", englishName: "Kannada", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "ml", nativeName: "മലയാളം", englishName: "Malayalam", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "ro", nativeName: "Română", englishName: "Romanian", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "el", nativeName: "Ελληνικά", englishName: "Greek", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "cs", nativeName: "Čeština", englishName: "Czech", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
  { code: "sv", nativeName: "Svenska", englishName: "Swedish", rtl: false, useVazirmatn: false, byteUnits: EN_UNITS },
];

export const LOCALE_META_BY_CODE: Readonly<Record<AppLocale, LocaleMeta>> = Object.fromEntries(
  LOCALE_META_LIST.map((m) => [m.code, m]),
) as Record<AppLocale, LocaleMeta>;

export const RTL_LOCALES: ReadonlySet<AppLocale> = new Set(
  LOCALE_META_LIST.filter((m) => m.rtl).map((m) => m.code),
);

export const VAZIRMATN_LOCALES: ReadonlySet<AppLocale> = new Set(
  LOCALE_META_LIST.filter((m) => m.useVazirmatn).map((m) => m.code),
);

const SUPPORTED_SET: ReadonlySet<string> = new Set(ALL_LOCALE_CODES);

export function isSupportedLocale(code: string): code is AppLocale {
  return SUPPORTED_SET.has(code);
}

export interface DeviceLocaleLike {
  languageCode?: string | null;
  languageTag?: string | null;
  scriptCode?: string | null;
  regionCode?: string | null;
}

/** Map a device locale tag/object (including script/region variants) to a supported AppLocale. */
export function matchDeviceLocale(entry: DeviceLocaleLike | string | undefined): AppLocale | null {
  if (!entry) return null;
  const tag = typeof entry === "string" ? entry : (entry.languageTag ?? "");
  const parts = tag.replace(/_/g, "-").split("-").filter(Boolean);
  const lang = (
    (typeof entry === "string" ? parts[0] : (entry.languageCode ?? parts[0])) ?? ""
  ).toLowerCase();
  const script = (
    (typeof entry === "string"
      ? parts.find((p) => p.length === 4)
      : (entry.scriptCode ?? parts.find((p) => p.length === 4))) ?? ""
  ).toLowerCase();
  const region = (
    (typeof entry === "string"
      ? parts.find((p, i) => i > 0 && p.length === 2)
      : (entry.regionCode ?? parts.find((p, i) => i > 0 && p.length === 2))) ?? ""
  ).toUpperCase();

  if (!lang) return null;
  if (lang === "zh") {
    if (script === "hant" || region === "TW" || region === "HK" || region === "MO") return "zh-Hant";
    return "zh-Hans";
  }
  if (lang === "pt") {
    return region === "PT" ? "pt-PT" : "pt-BR";
  }
  if (lang === "pa") {
    return script === "arab" || region === "PK" ? "pa-Arab" : "pa-Guru";
  }
  if (lang === "az") {
    return script === "arab" || region === "IR" ? "az-Arab" : "az-Latn";
  }
  if (lang === "fa") {
    return region === "AF" ? "prs" : "fa";
  }
  if (lang === "prs") return "prs";
  if (lang === "ku") {
    return script === "arab" || region === "IQ" || region === "IR" ? "ckb" : "kmr";
  }
  if (lang === "tl") return "fil";
  if (lang === "iw") return "he";
  if (lang === "in") return "id";
  if (isSupportedLocale(lang)) return lang;
  return null;
}
