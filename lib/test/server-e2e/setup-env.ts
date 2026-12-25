import { inject } from "vitest";

// Must run before any module reads lib/config (API_BASE_URL is computed on import).
process.env.EXPO_PUBLIC_API_URL = inject("apiUrl");

// The DB gate is a process-wide singleton; every client stack here is "unlocked".
const { appLockStore } = await import("@/lib/session/app-lock-store");
appLockStore.unlock();

// Server-e2e sequential registrationId generator: gives every device created in this run a
// distinct 14-bit value (1..16380) so ordinary suites stay deterministic. SEC-51 dropped the
// server's UNIQUE (UserId, RegistrationId) constraint; tests that explicitly verify duplicate
// registrationIds use withForcedRegistrationId() below. Test-only: app code is untouched.
const REGISTRATION_ID_MAX = 16380;
const counterKey = "__gdotServerE2eRegistrationIdCounter";
const overrideKey = "__gdotServerE2eRegistrationIdOverride";
const g = globalThis as Record<string, unknown>;
let nextRegistrationId = typeof g[counterKey] === "number" ? (g[counterKey] as number) : 0;
const nextUniqueRegistrationId = async (): Promise<number> => {
  const override = g[overrideKey];
  if (typeof override === "number") return override;
  nextRegistrationId = (nextRegistrationId % REGISTRATION_ID_MAX) + 1;
  g[counterKey] = nextRegistrationId;
  return nextRegistrationId;
};

/** Temporarily force every generated Signal registrationId within fn, restoring afterwards. */
export async function withForcedRegistrationId<T>(
  registrationId: number,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = g[overrideKey];
  g[overrideKey] = registrationId;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete g[overrideKey];
    else g[overrideKey] = prev;
  }
}
const { NodeLibSignalProvider } = await import("@/lib/crypto/providers/node-libsignal-provider");
const { NativeLibSignalProvider } = await import("@/lib/crypto/providers/native-libsignal-provider");
NodeLibSignalProvider.prototype.generateRegistrationId = nextUniqueRegistrationId;
NativeLibSignalProvider.prototype.generateRegistrationId = nextUniqueRegistrationId;
