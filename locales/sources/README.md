# GDOT Chat — Multi-Language Source Format & Translator Guide

## Folder & File Format
Each additional language lives in `locales/sources/<localeCode>/`, split into several JSON files (so every file stays ≤ 800 lines):
- `locales/sources/<localeCode>/part1.json` (~550 keys)
- `locales/sources/<localeCode>/part2.json` (~550 keys)
- `locales/sources/<localeCode>/part3.json` (~550 keys)
- `locales/sources/<localeCode>/part-calendar.json` — calendar and date strings (present for every locale folder, including `_template`)
- `locales/sources/<localeCode>/part-plurals.json` — extra plural forms, only for languages that need them (`ar`, `be`, `cs`, `he`, `pl`, `ro`, `ru`, `uk`)

The built packs are written to `assets/locales/<localeCode>.json.gz`.

Start by copying `locales/sources/_template/` to `locales/sources/<localeCode>/` and translating every string value in place. Do **not** import `locales/sources/` from app code (Metro must never bundle raw sources).

## Registered Locale Codes (66 to translate)
All 68 locales (`en`, `fa`, + 66) are registered in `lib/i18n/locales-meta.ts` (`ALL_LOCALE_CODES`):
`ar, tr, az-Latn, az-Arab, ru, ckb, kmr, zh-Hans, zh-Hant, fr, es, pt-BR, pt-PT, it, de, prs, ps, ur, uk, hi, id, ja, ko, he, bn, vi, tg, pl, nl, th, sw, fil, ms, ta, te, mr, my, ug, bo, am, ti, tk, uz, kk, ky, be, km, lo, bal, so, si, ne, pa-Guru, pa-Arab, gu, ha, om, mn, jv, yo, kn, ml, ro, el, cs, sv`

RTL locales: `fa, ar, az-Arab, ckb, prs, ps, ur, he, ug, bal, pa-Arab`.

## Strict Translation Rules
1. **Placeholders**: Preserve every `{placeholder}` token verbatim (same spelling, same set of placeholders as English). Reorder freely for natural grammar.
2. **Plurals**: Every `.one` / `.other` key in `en` must be translated naturally for the target language. Runtime plural selection uses `lib/i18n/plural-rules.ts` (full CLDR `zero/one/two/few/many/other` with `other` fallback).
3. **Brand name**: Keep **GDOT Chat** in Latin letters for all 66 new languages (only `fa` uses «جی‌دات چت»).
4. **Theme names**: Theme names live in `constants/theme.ts` and stay in English.
5. **Security warnings**: Translate **faithfully and completely — never soften** identity-change, key-changed, server-trust/fingerprint, hardware-key (`Secure Enclave / StrongBox / TEE`), witness/checker failure, account-deletion, sign-out, or mesh radio visibility warnings.
6. **Technical tokens / LTR isolation**: Keep `gdot-s1-…`, `sha256/…`, `@`, and URLs verbatim. The runtime wraps LTR tokens via `ltrIsolate()` in RTL locales.
7. **Digits & Calendar**:
   - **Dari (`prs`)**: Uses Solar Hijri with Afghan month names and Persian digits (handled automatically by `lib/i18n/format.ts`); write numbers inside Dari text with Persian digits (`۰-۹`).
   - **Calendar and digit defaults are per language** (`lib/i18n/locale-conventions.ts`). Persian (`fa`), Dari (`prs`), and Pashto (`ps`) default to the Solar Hijri calendar and Persian digits. Thai (`th`) defaults to the Buddhist calendar. Amharic (`am`), Tigrinya (`ti`), and Oromo (`om`) default to the Ethiopian calendar. Nepali (`ne`) defaults to Bikram Sambat and Devanagari digits. Arabic (`ar`) defaults to Gregorian but uses Arabic-Indic digits, and offers the Umm al-Qura Hijri calendar as its local calendar. Bengali (`bn`), Burmese (`my`), Khmer (`km`), and Lao (`lo`) default to their own digits. Hebrew (`he`), Traditional Chinese (`zh-Hant`), and Japanese (`ja`) default to Gregorian and offer the Hebrew, Minguo, and Japanese-era calendars as local options.
   - **All other new locales**: Gregorian calendar and Western digits (`0-9`).
   - Users can override both in Settings: calendar `default` / `gregorian` / `local`, digits `default` / `latin` / `local`.
8. **No translation-status notes**: Do NOT add any "auto-translated", "pending", "beta", or "in review" notes anywhere.
9. **Glossary**: Follow `locales/sources/GLOSSARY.json` for consistent security and product terminology within each language.

## Validation & Pack Generation
- Validate a single locale while working:
  ```bash
  node scripts/validate-locale.mjs <localeCode>
  ```
- After all locales in a batch are ready, rebuild all compressed packs + SHA-256 manifest:
  ```bash
  node scripts/build-locale-packs.mjs
  node scripts/build-locale-packs.mjs --check
  ```
