/**
 * Device Signing Key (Phase 1 step 3): P-256 in the Secure Enclave / StrongBox / TEE (software
 * fallback) via HardwareKeys. Certified either by the MIK (Ed25519) or endorsed by an already
 * active device's DSK (P-256) — the two cert kinds of the device list.
 */
import { DSK_ALIAS, type CreatedSigningKey, type HardwareKeys } from "./hardware-keys";
import { dskCertMessage, dskEndorseMessage, type DskCertFields } from "./hash";
import type { Mik } from "./mik";
import { verifyEd25519, verifyP256 } from "./signatures";

export function createDsk(hw: HardwareKeys, alias: string = DSK_ALIAS): Promise<CreatedSigningKey> {
  return hw.createSigningKey(alias);
}

/** MIK cert of this device's DSK. */
export function certifyDsk(mik: Mik, fields: DskCertFields): Uint8Array {
  return mik.sign(dskCertMessage(fields));
}

/** The active device (endorser) signs a new device's DSK with its own hardware DSK. */
export async function endorseDsk(
  hw: HardwareKeys,
  fields: DskCertFields & { endorserDeviceId: string },
  endorserAlias: string = DSK_ALIAS,
): Promise<Uint8Array> {
  if (fields.endorserDeviceId === fields.deviceId) throw new Error("a device cannot endorse itself");
  return hw.sign(endorserAlias, dskEndorseMessage(fields));
}

export function checkDskMikCert(mikPublic: Uint8Array, fields: DskCertFields, sig: Uint8Array): boolean {
  return verifyEd25519(mikPublic, dskCertMessage(fields), sig);
}

export function checkDskEndorsement(
  endorserDskPublic: Uint8Array,
  fields: DskCertFields & { endorserDeviceId: string },
  sig: Uint8Array,
): boolean {
  return verifyP256(endorserDskPublic, dskEndorseMessage(fields), sig);
}
