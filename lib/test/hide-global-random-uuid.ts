/**
 * Test helper: makes `globalThis.crypto.randomUUID` unavailable, like on Hermes, and restores it
 * afterwards. In Node the method lives on Crypto.prototype, so it is shadowed with an own
 * `undefined` property instead of deleted.
 *
 * In Node `globalThis.crypto` is the same object as `node:crypto`'s `webcrypto`, which the
 * expo-crypto test stub uses to generate UUIDs. The stub keeps its own reference to the generator
 * (`lib/test/expo-crypto-stub.ts`), so @/lib/crypto/random-id keeps working while the global is hidden.
 */
export function hideGlobalRandomUUID(): () => void {
  const target = globalThis.crypto as object;
  const hadOwn = Object.prototype.hasOwnProperty.call(target, "randomUUID");
  const ownDescriptor = Object.getOwnPropertyDescriptor(target, "randomUUID");
  Object.defineProperty(target, "randomUUID", { value: undefined, configurable: true, writable: true, enumerable: false });
  if (typeof (globalThis.crypto as { randomUUID?: unknown }).randomUUID === "function") {
    throw new Error("could not hide globalThis.crypto.randomUUID");
  }
  return () => {
    if (hadOwn && ownDescriptor) Object.defineProperty(target, "randomUUID", ownDescriptor);
    else Reflect.deleteProperty(target, "randomUUID");
  };
}

export const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
