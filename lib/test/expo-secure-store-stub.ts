const store = new Map<string, string>();
const lastOptions = new Map<string, SecureStoreOptions | undefined>();
const getCalls: { key: string; options?: SecureStoreOptions }[] = [];
const setCalls: { key: string; options?: SecureStoreOptions }[] = [];
let canUseBiometric = false;
/** One-shot read failures (e.g. an invalidated biometric key): key → error. */
const failNextGet = new Map<string, Error>();

export const WHEN_UNLOCKED = 1;
export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = 2;
export const AFTER_FIRST_UNLOCK = 3;
export const AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY = 4;
export const ALWAYS = 5;
export const ALWAYS_THIS_DEVICE_ONLY = 6;
export const WHEN_PASSCODE_SET_THIS_DEVICE_ONLY = 7;

export type SecureStoreOptions = {
  keychainAccessible?: number;
  requireAuthentication?: boolean;
  authenticationPrompt?: string;
  keychainService?: string;
};

export async function setItemAsync(
  key: string,
  value: string,
  options?: SecureStoreOptions,
): Promise<void> {
  lastOptions.set(key, options);
  setCalls.push({ key, options });
  store.set(key, value);
}

export async function getItemAsync(
  key: string,
  options?: SecureStoreOptions,
): Promise<string | null> {
  getCalls.push({ key, options });
  const fail = failNextGet.get(key);
  if (fail) {
    failNextGet.delete(key);
    throw fail;
  }
  return store.has(key) ? store.get(key)! : null;
}

export async function deleteItemAsync(
  key: string,
  _options?: SecureStoreOptions,
): Promise<void> {
  store.delete(key);
}

export function canUseBiometricAuthentication(): boolean {
  return canUseBiometric;
}

export function __setCanUseBiometricAuthentication(value: boolean): void {
  canUseBiometric = value;
}

export async function isAvailableAsync(): Promise<boolean> {
  return true;
}

export function __resetSecureStoreStub(): void {
  store.clear();
  lastOptions.clear();
  getCalls.length = 0;
  setCalls.length = 0;
  canUseBiometric = false;
  failNextGet.clear();
}

/** Test-only: the next read of `key` throws `error` (like the OS rejecting an invalidated key). */
export function __failNextGet(key: string, error: Error): void {
  failNextGet.set(key, error);
}

export function __getLastOptions(
  key: string,
): SecureStoreOptions | undefined {
  return lastOptions.get(key);
}

export function __getGetCalls(): { key: string; options?: SecureStoreOptions }[] {
  return [...getCalls];
}

export function __getSetCalls(): { key: string; options?: SecureStoreOptions }[] {
  return [...setCalls];
}

export function __clearCallLog(): void {
  getCalls.length = 0;
  setCalls.length = 0;
}

/** Keys currently stored (tests assert a wipe left nothing behind). */
export function __keys(): string[] {
  return [...store.keys()];
}
