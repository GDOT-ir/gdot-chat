import { dummyDuressRecord, parseDuressRecord, serializeDuressRecord, type DuressRecord } from "../duress-verifier";
import { SECURE_STORE_DURESS_KEY } from "../constants";
import { secureGet, secureSet } from "./secure-storage";

export async function readDuressRaw(): Promise<string | null> {
  return secureGet(SECURE_STORE_DURESS_KEY);
}

export async function readDuress(): Promise<DuressRecord | null> {
  return parseDuressRecord(await readDuressRaw().catch(() => null));
}

export async function writeDuress(r: DuressRecord): Promise<void> {
  await secureSet(SECURE_STORE_DURESS_KEY, serializeDuressRecord(r));
}

/** A duress record always exists next to a PIN envelope (random when no duress PIN is set). */
export async function ensureDuressRecord(): Promise<DuressRecord> {
  const r = await readDuress();
  if (r) return r;
  const dummy = dummyDuressRecord();
  await writeDuress(dummy);
  return dummy;
}
