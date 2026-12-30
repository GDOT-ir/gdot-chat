/**
 * Runtime loader for Metro-bundled gzipped values-only locale packs (Option 3).
 * - Verifies each pack's SHA-256 against PACK_LOCALE_HASHES before decompressing.
 * - Gunzips with fflate and zips values onto EN_KEYS_SORTED.
 * - Caches ONLY the single active locale in memory; falls back silently to English on any error.
 */
import { fastSha256 as sha256 } from "@/lib/crypto/fast-crypto";
import { gunzipSync } from "fflate";

import { EN_MESSAGES, type MessageKey } from "@/locales/en";
import type { AppLocale, PackLocale } from "./locales-meta";
import { PACK_LOCALE_ASSETS, PACK_LOCALE_HASHES } from "./pack-manifest";

export const EN_KEYS_SORTED: readonly MessageKey[] = (
  Object.keys(EN_MESSAGES) as MessageKey[]
).sort();

let cachedLocale: PackLocale | null = null;
let cachedCatalog: LocaleCatalog | null = null;
const inflight = new Map<PackLocale, Promise<LocaleCatalog | null>>();

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

/** Verify SHA-256 integrity, gunzip, parse values array, and zip onto EN_KEYS_SORTED. */
export type LocaleCatalog = Record<MessageKey, string> & Record<string, string>;

export function verifyAndDecodePack(
  gzBytes: Uint8Array,
  expectedSha256: string,
  keys: readonly MessageKey[] = EN_KEYS_SORTED,
): LocaleCatalog | null {
  try {
    if (bytesToHex(sha256(gzBytes)) !== expectedSha256) {
      return null;
    }
    const jsonBytes = gunzipSync(gzBytes);
    const text = new TextDecoder("utf-8").decode(jsonBytes);
    const parsed: unknown = JSON.parse(text);
    let values: unknown[];
    let extras: Record<string, unknown> | null = null;
    if (Array.isArray(parsed)) {
      values = parsed;
    } else if (
      parsed &&
      typeof parsed === "object" &&
      Array.isArray((parsed as { v?: unknown }).v)
    ) {
      values = (parsed as { v: unknown[] }).v;
      const rawExtras = (parsed as { x?: unknown }).x;
      if (rawExtras !== undefined) {
        if (!rawExtras || typeof rawExtras !== "object" || Array.isArray(rawExtras)) return null;
        extras = rawExtras as Record<string, unknown>;
      }
    } else {
      return null;
    }
    if (values.length !== keys.length) {
      return null;
    }
    const out = {} as LocaleCatalog;
    for (let i = 0; i < keys.length; i++) {
      const val = values[i];
      if (typeof val !== "string") return null;
      out[keys[i]] = val;
    }
    if (extras) {
      for (const [k, v] of Object.entries(extras)) {
        if (typeof v !== "string") return null;
        out[k] = v;
      }
    }
    return out;
  } catch {
    return null;
  }
}

export function getCachedPack(locale: AppLocale): LocaleCatalog | null {
  if (locale === "en") return EN_MESSAGES as LocaleCatalog;
  return cachedLocale === locale ? cachedCatalog : null;
}

export function clearPackCache(): void {
  cachedLocale = null;
  cachedCatalog = null;
}

function readNodePackSync(locale: PackLocale): Uint8Array | null {
  if (typeof process === "undefined" || !process.versions?.node) return null;
  try {
    // Dynamic require avoids Metro bundling Node built-ins on React Native.
    const req = Function("return require")() as NodeJS.Require;
    const fs = req("node:fs") as typeof import("node:fs");
    const path = req("node:path") as typeof import("node:path");
    const p = path.resolve(process.cwd(), "assets", "locales", `${locale}.json.gz`);
    if (!fs.existsSync(p)) return null;
    return new Uint8Array(fs.readFileSync(p));
  } catch {
    return null;
  }
}

/** Synchronous load helper for Node/Vitest/Jest tests so setActiveLocale(locale) works immediately. */
export function loadPackSyncInNode(locale: PackLocale): LocaleCatalog | null {
  if (cachedLocale === locale && cachedCatalog) return cachedCatalog;
  const expected = PACK_LOCALE_HASHES[locale];
  if (!expected) return null;
  const gz = readNodePackSync(locale);
  if (!gz) return null;
  const decoded = verifyAndDecodePack(gz, expected);
  if (!decoded) return null;
  cachedLocale = locale;
  cachedCatalog = decoded;
  return decoded;
}

async function readNativePackBytes(locale: PackLocale): Promise<Uint8Array | null> {
  const getter = PACK_LOCALE_ASSETS[locale];
  if (!getter) return null;
  try {
    const [{ Asset }, { File }] = await Promise.all([
      import("expo-asset"),
      import("expo-file-system"),
    ]);
    const asset = Asset.fromModule(getter());
    if (!asset.localUri) {
      await asset.downloadAsync();
    }
    const uri = asset.localUri ?? asset.uri;
    if (!uri) return null;
    return await new File(uri).bytes();
  } catch {
    return null;
  }
}

/**
 * Load and cache a locale pack on demand. Keeps only the active locale in memory.
 * Returns null on missing pack, I/O failure, or SHA-256 mismatch (caller falls back to en).
 */
export async function loadLocalePack(locale: AppLocale): Promise<LocaleCatalog | null> {
  if (locale === "en") {
    clearPackCache();
    return EN_MESSAGES;
  }
  if (cachedLocale === locale && cachedCatalog) {
    return cachedCatalog;
  }
  const existing = inflight.get(locale);
  if (existing) return existing;

  const task = (async (): Promise<LocaleCatalog | null> => {
    const expected = PACK_LOCALE_HASHES[locale];
    if (!expected) return null;
    const gz = readNodePackSync(locale) ?? (await readNativePackBytes(locale));
    if (!gz) return null;
    const decoded = verifyAndDecodePack(gz, expected);
    if (!decoded) return null;
    cachedLocale = locale;
    cachedCatalog = decoded;
    return decoded;
  })();

  inflight.set(locale, task);
  try {
    return await task;
  } finally {
    inflight.delete(locale);
  }
}
