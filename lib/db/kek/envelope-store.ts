import { LOCAL_ERA_ALIAS, type HardwareKeys } from "@/lib/identity/hardware-keys";
import {
  SECURE_STORE_KEK_MODE_KEY,
  SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY,
  SECURE_STORE_PIN_WRAPPED_KEK_KEY,
} from "../constants";
import {
  parseLocalKeyEnvelope,
  serializeLocalKeyEnvelope,
  type LocalKeyEnvelope,
} from "../local-key-envelope";
import { secureDelete, secureGet, secureSet } from "./secure-storage";

export async function readEnvelopeRaw(): Promise<string | null> {
  return secureGet(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY);
}

export async function readEnvelope(): Promise<LocalKeyEnvelope | null> {
  const raw = await readEnvelopeRaw();
  return raw === null ? null : parseLocalKeyEnvelope(raw);
}

export async function hasPinBlob(): Promise<boolean> {
  return (
    (await secureGet(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY)) !== null ||
    (await secureGet(SECURE_STORE_PIN_WRAPPED_KEK_KEY)) !== null
  );
}

export async function readLegacyPinBlobRaw(): Promise<string | null> {
  return secureGet(SECURE_STORE_PIN_WRAPPED_KEK_KEY);
}

export async function readStoredLockMode(): Promise<string | null> {
  return secureGet(SECURE_STORE_KEK_MODE_KEY);
}

export async function writeStoredLockMode(mode: string): Promise<void> {
  await secureSet(SECURE_STORE_KEK_MODE_KEY, mode);
}

/**
 * Round 10: has a hardware-bound envelope ever been written on this phone? Answered by a hardware
 * key (LOCAL_ERA_ALIAS) that SecureStore/file access cannot delete or restore from a backup.
 */
export async function envelopeEraStarted(keys: HardwareKeys): Promise<boolean> {
  return (await keys.securityLevel(LOCAL_ERA_ALIAS).catch(() => null)) !== null;
}

/** Best effort: a failure leaves the (already written) envelope in place and only the extra guard missing. */
export async function markEnvelopeEra(keys: HardwareKeys): Promise<void> {
  try {
    if (!(await envelopeEraStarted(keys))) await keys.ensureWrapKey(LOCAL_ERA_ALIAS);
  } catch {
    /* the next successful unlock tries again */
  }
}

export async function writeEnvelope(keys: HardwareKeys, env: LocalKeyEnvelope): Promise<void> {
  await secureSet(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY, serializeLocalKeyEnvelope(env));
  // Marker after the envelope (never "marker without envelope" after a crash), before the old blob goes.
  await markEnvelopeEra(keys);
  // The PIN-only blob (no hardware binding) is gone as soon as the envelope exists.
  await secureDelete(SECURE_STORE_PIN_WRAPPED_KEK_KEY);
}
