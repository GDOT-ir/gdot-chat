import { inject } from "vitest";

// Must run before any module reads lib/config (API_BASE_URL is computed on import).
process.env.EXPO_PUBLIC_API_URL = inject("apiUrl");

// The DB gate is a process-wide singleton; every client stack here is "unlocked".
const { appLockStore } = await import("@/lib/session/app-lock-store");
appLockStore.unlock();
