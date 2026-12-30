/**
 * Jest-only locale packs, compressed in memory from the current translation sources.
 * The real pack loader still verifies SHA-256, decompresses and decodes these bytes.
 * Vitest continues to verify the packs written by scripts/build-locale-packs.mjs.
 */
import type { PackLocale, AppLocale } from "@/lib/i18n/locales-meta";

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const root = path.resolve(__dirname, "../..");
const URI_PREFIX = "file:///jest-locale-packs/";

type FixturePack = { bytes: Buffer; hash: string; assetId: number; locale: PackLocale };
const packs = new Map<string, FixturePack>();
const assets = new Map<number, FixturePack>();
export const nativeLocalePackReads: string[] = [];

function isPackLocale(locale: string): locale is PackLocale {
  const { ALL_LOCALE_CODES } = require("@/lib/i18n/locales-meta") as typeof import("@/lib/i18n/locales-meta");
  return locale !== "en" && (ALL_LOCALE_CODES as readonly string[]).includes(locale);
}

function readCatalog(locale: PackLocale): Record<string, string> {
  if (locale === "fa") {
    const { FA_MESSAGES } = require("@/locales/fa") as typeof import("@/locales/fa");
    return { ...FA_MESSAGES };
  }
  const dir = path.join(root, "locales", "sources", locale);
  const catalog: Record<string, string> = {};
  if (!fs.existsSync(dir)) return catalog;
  for (const file of fs.readdirSync(dir).sort()) {
    if (!file.endsWith(".json")) continue;
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) as Record<string, unknown>;
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") catalog[key] = value;
    }
  }
  return catalog;
}

export function fixturePack(locale: string): FixturePack | undefined {
  const cached = packs.get(locale);
  if (cached) return cached;
  if (!isPackLocale(locale)) return undefined;

  const { EN_MESSAGES } = require("@/locales/en") as typeof import("@/locales/en");
  const { requiredPluralCategories } = require("@/lib/i18n/plural-rules") as typeof import("@/lib/i18n/plural-rules");
  const catalog = readCatalog(locale);
  const keys = Object.keys(EN_MESSAGES).sort();
  const values = keys.map((key) => {
    const value = catalog[key];
    if (typeof value !== "string" || !value.trim()) {
      throw new Error("Missing test translation: " + locale + " / " + key);
    }
    return value;
  });

  const extras: Record<string, string> = {};
  for (const key of keys) {
    if (!key.endsWith(".one")) continue;
    const stem = key.slice(0, -4);
    if (!(stem + ".other" in EN_MESSAGES)) continue;
    for (const category of requiredPluralCategories(locale as AppLocale)) {
      if (category === "one" || category === "other") continue;
      const extraKey = stem + "." + category;
      const value = catalog[extraKey];
      if (typeof value !== "string") {
        throw new Error("Missing test plural translation: " + locale + " / " + extraKey);
      }
      extras[extraKey] = value;
    }
  }

  const payload = Object.keys(extras).length ? { v: values, x: extras } : values;
  const bytes = zlib.gzipSync(Buffer.from(JSON.stringify(payload), "utf8"));
  const pack: FixturePack = {
    bytes,
    hash: crypto.createHash("sha256").update(bytes).digest("hex"),
    assetId: -100000 - packs.size,
    locale,
  };
  packs.set(locale, pack);
  assets.set(pack.assetId, pack);
  return pack;
}

export function fixturePackForAsset(assetId: unknown): FixturePack | undefined {
  return typeof assetId === "number" ? assets.get(assetId) : undefined;
}

export function localePackManifest() {
  return {
    PACK_LOCALE_HASHES: new Proxy({} as Partial<Record<PackLocale, string>>, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && isPackLocale(prop)) return fixturePack(prop)?.hash;
        return Reflect.get(target, prop, receiver);
      },
    }),
    PACK_LOCALE_ASSETS: new Proxy({} as Partial<Record<PackLocale, () => number>>, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && isPackLocale(prop)) {
          return () => fixturePack(prop)!.assetId;
        }
        return Reflect.get(target, prop, receiver);
      },
    }),
  };
}

function withOverride<T extends object>(actual: T, name: string, value: unknown): T {
  const descriptors: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(actual);
  descriptors[name] = { configurable: true, enumerable: true, writable: true, value };
  return Object.defineProperties({}, descriptors) as T;
}

export function withLocaleAssets(actual: typeof import("expo-asset")): typeof import("expo-asset") {
  class LocaleAsset extends actual.Asset {
    static override fromModule(...args: Parameters<typeof actual.Asset.fromModule>): import("expo-asset").Asset {
      const pack = fixturePackForAsset(args[0]);
      if (!pack) return actual.Asset.fromModule(...args);
      const asset = {
        uri: URI_PREFIX + pack.locale + ".json.gz",
        localUri: null as string | null,
        async downloadAsync() {
          asset.localUri = asset.uri;
        },
      };
      return asset as unknown as import("expo-asset").Asset;
    }
  }
  return withOverride(actual, "Asset", LocaleAsset);
}

export function withLocaleFileSystem(actual: typeof import("expo-file-system")): typeof import("expo-file-system") {
  const OriginalFile = actual.File;
  const WrappedFile: typeof OriginalFile = new Proxy(OriginalFile, {
    construct(target, args: unknown[], newTarget) {
      const uri = args[0];
      if (typeof uri === "string" && uri.startsWith(URI_PREFIX)) {
        const locale = uri.slice(URI_PREFIX.length, -".json.gz".length);
        const pack = fixturePack(locale);
        if (!pack) throw new Error("Unknown test locale asset: " + uri);
        return {
          uri,
          async bytes() {
            nativeLocalePackReads.push(locale);
            return new Uint8Array(pack.bytes);
          },
        } as object;
      }
      return Reflect.construct(target, args, newTarget === WrappedFile ? target : newTarget) as object;
    },
  });
  return withOverride(actual, "File", WrappedFile);
}

/**
 * Jest does not transform the loader's dynamic import() calls. Compile the actual
 * loader to CommonJS for Jest, retaining its native asset reading and verification.
 */
export function nativePackLoaderForJest(): typeof import("@/lib/i18n/pack-loader") {
  const ts = require("typescript") as typeof import("typescript");
  const filename = path.join(root, "lib", "i18n", "pack-loader.ts");
  const compiled = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    fileName: filename,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  }).outputText;
  const loadedModule = { exports: {} as typeof import("@/lib/i18n/pack-loader") };
  const localRequire = (name: string): unknown => {
    if (name.startsWith("./")) return require(path.resolve(path.dirname(filename), name));
    return require(name);
  };
  const execute = new Function("require", "module", "exports", compiled) as (
    req: typeof localRequire,
    mod: typeof loadedModule,
    exports: typeof loadedModule.exports,
  ) => void;
  execute(localRequire, loadedModule, loadedModule.exports);
  return loadedModule.exports;
}
