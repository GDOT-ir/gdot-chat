import Constants from "expo-constants";

export type ApiUrlEnv = {
  readonly EXPO_PUBLIC_API_URL?: string | undefined;
};

/**
 * Default env for resolveApiBaseUrl. Each EXPO_PUBLIC_* value must be read through a literal
 * `process.env.EXPO_PUBLIC_...` member expression: Expo's bundler only inlines those into
 * standalone/release bundles. Reading through an alias, a cast, destructuring, or a computed
 * key leaves the value undefined in the built app.
 */
function readDefaultEnv(): ApiUrlEnv {
  return {
    EXPO_PUBLIC_API_URL: process.env.EXPO_PUBLIC_API_URL,
  };
}

/**
 * Canonical REST base: no trailing slash, and always ending in exactly one `/v1`.
 * A bare origin (`https://example.com`, `https://example.com/`, `http://127.0.0.1:5066`) gets `/v1`
 * appended, because every API path (`/accounts/...`) is relative to `/v1`. A URL that already ends
 * in `/v1` (or `/v1/`, or repeated `/v1/v1`) keeps a single `/v1`. A custom path prefix
 * (`https://example.com/chat`) is kept and gets `/v1` appended (`https://example.com/chat/v1`).
 */
export function ensureApiVersionPath(url: string): string {
  let base = url.trim().replace(/\/+$/, "");
  while (/\/v1\/v1$/i.test(base)) {
    base = base.slice(0, -3);
  }
  if (/\/v1$/i.test(base)) {
    return base.slice(0, -3) + "/v1";
  }
  return base + "/v1";
}

/**
 * Resolve REST API base including /v1. No hardcoded LAN IP fallback.
 * Pass `extraApiBaseUrl` explicitly (including null) to bypass expo-constants.
 */
export function resolveApiBaseUrl(
  env: ApiUrlEnv = readDefaultEnv(),
  extraApiBaseUrl?: string | null,
): string {
  const fromExtraRaw =
    arguments.length >= 2
      ? extraApiBaseUrl
      : (Constants.expoConfig?.extra?.apiBaseUrl as string | undefined);
  const fromEnv = env.EXPO_PUBLIC_API_URL?.trim() || undefined;
  const fromExtra = fromExtraRaw?.trim() || undefined;
  const raw = fromEnv ?? fromExtra;

  if (raw) {
    return ensureApiVersionPath(raw);
  }

  const message =
    "EXPO_PUBLIC_API_URL is required (e.g. http://192.168.x.x:5066/v1). " +
    "Copy .env.example to .env and set it for your machine/emulator. " +
    "There is no hardcoded LAN IP fallback.";

  if (typeof __DEV__ !== "undefined" && __DEV__) {
    throw new Error(message);
  }

  throw new Error("EXPO_PUBLIC_API_URL is not configured for this build.");
}
