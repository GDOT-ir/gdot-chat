/**
 * Hashes and domain-separated signing messages for the device list (identical in C#:
 * server/GdotChat.Application/Identity/DeviceListHashing.cs). Domain strings are ASCII
 * and none is a prefix of another.
 */
import { sha256 } from "@noble/hashes/sha2.js";

import { concatBytes, utf8, uuidToBytes } from "./bytes";
import { HW_LEVEL_CODES, type HwLevel } from "./types";

export const DOMAIN_LIST_HASH = "gdot/dl/v1";
export const DOMAIN_LIST_SIG = "gdot/dl-sig/v1";
export const DOMAIN_USK_CERT = "gdot/usk/v1";
export const DOMAIN_DSK_CERT = "gdot/dsk/v1";
export const DOMAIN_DSK_ENDORSE = "gdot/dsk-endorse/v1";

/** listHash = SHA-256("gdot/dl/v1" || body). Chains versions via prevHash. */
export function listHash(body: Uint8Array): Uint8Array {
  return sha256(concatBytes(utf8(DOMAIN_LIST_HASH), body));
}

/** What every list signer (MIK, DSK, both DSK2 signers) signs. */
export function listSigMessage(body: Uint8Array): Uint8Array {
  return concatBytes(utf8(DOMAIN_LIST_SIG), listHash(body));
}

/** MIK → USK certificate message. */
export function uskCertMessage(accountId: string, uskPublic: Uint8Array): Uint8Array {
  return concatBytes(utf8(DOMAIN_USK_CERT), uuidToBytes(accountId), uskPublic);
}

export type DskCertFields = {
  accountId: string;
  deviceId: string;
  dskPublic: Uint8Array;
  identityKey: Uint8Array;
  hwLevel: HwLevel;
};

/** MIK → DSK certificate: binds the device id, its DSK, its Signal identity key and hw level. */
export function dskCertMessage(f: DskCertFields): Uint8Array {
  return concatBytes(
    utf8(DOMAIN_DSK_CERT),
    uuidToBytes(f.accountId),
    uuidToBytes(f.deviceId),
    f.dskPublic,
    f.identityKey,
    Uint8Array.of(HW_LEVEL_CODES[f.hwLevel]),
  );
}

/** Active DSK → new DSK endorsement (same fields, plus the endorsing device). */
export function dskEndorseMessage(f: DskCertFields & { endorserDeviceId: string }): Uint8Array {
  return concatBytes(
    utf8(DOMAIN_DSK_ENDORSE),
    uuidToBytes(f.accountId),
    uuidToBytes(f.endorserDeviceId),
    uuidToBytes(f.deviceId),
    f.dskPublic,
    f.identityKey,
    Uint8Array.of(HW_LEVEL_CODES[f.hwLevel]),
  );
}
