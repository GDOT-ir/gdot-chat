import type { StoredKyberPreKey } from "@/lib/db/crypto-key-store";
import type { IdentityKeyPair, PreKey, RegistrationKeyBundle, SignedPreKey } from "./types";

export interface PerKeyRegistrationGenerator {
  generateIdentityKeyPair(): Promise<IdentityKeyPair>;
  generateRegistrationId(): Promise<number>;
  generateSignedPreKey(identity: IdentityKeyPair, keyId: number): Promise<SignedPreKey>;
  generatePreKeys(startId: number, count: number): Promise<PreKey[]>;
  generateKyberPreKey?(identity: IdentityKeyPair, keyId: number, isLastResort: boolean): Promise<StoredKyberPreKey>;
}

export const DEFAULT_KYBER_PREKEY_COUNT = 11;

export function wipeRegistrationKeyBundle(bundle: Partial<RegistrationKeyBundle> | null | undefined): void {
  if (!bundle) return;
  bundle.identity?.privateKey.fill(0);
  bundle.signedPreKey?.privateKey.fill(0);
  for (const k of bundle.oneTimePreKeys ?? []) k.privateKey.fill(0);
  for (const k of bundle.kyberPreKeys ?? []) k.record.fill(0);
}

export function registrationCanceledError(): Error {
  const error = new Error("Registration was canceled");
  error.name = "AbortError";
  return error;
}

export function throwIfRegistrationCanceled(signal?: AbortSignal): void {
  if (signal?.aborted) throw registrationCanceledError();
}

/** Existing per-key generation, used by web, Node and older native builds. */
export async function generateRegistrationKeysIndividually(
  engine: PerKeyRegistrationGenerator,
  oneTimeCount: number,
  kyberCount: number = DEFAULT_KYBER_PREKEY_COUNT,
  signal?: AbortSignal,
): Promise<RegistrationKeyBundle> {
  const partial: Partial<RegistrationKeyBundle> & { kyberPreKeys: StoredKyberPreKey[] } = { kyberPreKeys: [] };
  try {
    throwIfRegistrationCanceled(signal);
    const identity = await engine.generateIdentityKeyPair();
    partial.identity = identity;
    throwIfRegistrationCanceled(signal);
    const registrationId = await engine.generateRegistrationId();
    throwIfRegistrationCanceled(signal);
    const signedPreKey = await engine.generateSignedPreKey(identity, 1);
    partial.signedPreKey = signedPreKey;
    throwIfRegistrationCanceled(signal);
    const oneTimePreKeys = await engine.generatePreKeys(1, oneTimeCount);
    partial.oneTimePreKeys = oneTimePreKeys;
    throwIfRegistrationCanceled(signal);
    if (typeof engine.generateKyberPreKey === "function") {
      for (let i = 0; i < kyberCount; i++) {
        throwIfRegistrationCanceled(signal);
        partial.kyberPreKeys.push(await engine.generateKyberPreKey(identity, i + 1, i === 0));
      }
    }
    throwIfRegistrationCanceled(signal);
    return { identity, registrationId, signedPreKey, oneTimePreKeys, kyberPreKeys: partial.kyberPreKeys };
  } catch (e) {
    wipeRegistrationKeyBundle(partial);
    throw e;
  }
}
