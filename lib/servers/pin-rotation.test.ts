import { p256 } from "@noble/curves/nist.js";
import { describe, expect, it } from "vitest";

import { bytesToBase64 } from "@/lib/crypto/encoding";
import { concatBytes, utf8 } from "@/lib/identity/bytes";
import {
  applyRotation,
  applyRotations,
  checkRotation,
  p256Spki,
  ROTATION_LABEL,
  spkiPin,
  type RotationStatement,
  type SignedRotation,
} from "@/lib/servers/pin-rotation";
import type { SpkiPin } from "@/lib/servers/profile-types";

function makeCaKey() {
  const priv = p256.utils.randomSecretKey();
  const pub = p256.getPublicKey(priv, false);
  const spki = p256Spki(pub);
  const pin = spkiPin(spki);
  return { priv, pub, spki, pin };
}

function signStmt(ca: ReturnType<typeof makeCaKey>, stmt: RotationStatement): SignedRotation {
  const body = utf8(JSON.stringify(stmt));
  const payload = concatBytes(ROTATION_LABEL, body);
  const sig = p256.sign(payload, ca.priv, { prehash: true }).toDERRawBytes();
  return {
    statement: bytesToBase64(body),
    signerSpki: bytesToBase64(ca.spki),
    signature: bytesToBase64(sig),
  };
}

const pinEntry = (sha256: string): SpkiPin => ({
  sha256,
  label: "test",
  source: "build",
  addedAt: 1000,
  removeAfter: null,
});

describe("signed pin rotation (gdot/pin-rotation/v1)", () => {
  const serverId = "11111111-2222-4333-8444-555555555555";
  const nowSec = 1_800_000_000;
  const nowMs = nowSec * 1000;

  it("accepts a valid statement signed by a pinned CA and applies add/backup/remove with grace period", () => {
    const caA = makeCaKey();
    const caB = makeCaKey();
    const caC = makeCaKey();

    const profile = {
      serverId,
      pins: [pinEntry(caA.pin)],
      backupPins: [pinEntry(caB.pin)],
      rotationSeq: 0,
    };

    const stmt: RotationStatement = {
      v: 1,
      serverId,
      seq: 1,
      addPins: [caC.pin],
      backupPins: [],
      removePins: [caA.pin],
      notBefore: nowSec - 60,
      notAfter: nowSec + 86_400,
    };

    const signed = signStmt(caA, stmt);
    const check = checkRotation(signed, profile, nowMs);
    expect(check.ok).toBe(true);
    if (!check.ok) return;

    const updated = applyRotation(profile, check.statement, nowMs);
    expect(updated.rotationSeq).toBe(1);
    expect(updated.pins.map((p) => p.sha256)).toContain(caC.pin);
    const removed = updated.pins.find((p) => p.sha256 === caA.pin);
    expect(removed?.removeAfter).toBe((nowSec + 86_400) * 1000);
  });

  it("rejects untrusted signer, tampered statement, wrong server, replayed seq, future notBefore, and empty result", () => {
    const caA = makeCaKey();
    const rogue = makeCaKey();
    const caB = makeCaKey();

    const profile = {
      serverId,
      pins: [pinEntry(caA.pin)],
      backupPins: [],
      rotationSeq: 5,
    };

    const baseStmt: RotationStatement = {
      v: 1,
      serverId,
      seq: 6,
      addPins: [caB.pin],
      backupPins: [],
      removePins: [],
      notBefore: nowSec - 60,
      notAfter: null,
    };

    expect(checkRotation(signStmt(rogue, baseStmt), profile, nowMs)).toEqual({ ok: false, reason: "untrusted_signer" });

    const good = signStmt(caA, baseStmt);
    const tampered: SignedRotation = { ...good, statement: bytesToBase64(utf8(JSON.stringify({ ...baseStmt, seq: 7 }))) };
    expect(checkRotation(tampered, profile, nowMs)).toEqual({ ok: false, reason: "bad_signature" });

    expect(checkRotation(signStmt(caA, { ...baseStmt, serverId: "99999999-9999-4999-8999-999999999999" }), profile, nowMs)).toEqual({
      ok: false,
      reason: "wrong_server",
    });

    expect(checkRotation(signStmt(caA, { ...baseStmt, seq: 5 }), profile, nowMs)).toEqual({ ok: false, reason: "old_seq" });
    expect(checkRotation(signStmt(caA, { ...baseStmt, notBefore: nowSec + 3600 }), profile, nowMs)).toEqual({ ok: false, reason: "not_yet" });

    expect(
      checkRotation(
        signStmt(caA, { ...baseStmt, addPins: [], backupPins: [], removePins: [caA.pin], notAfter: nowSec + 60 }),
        profile,
        nowMs,
      ),
    ).toEqual({ ok: false, reason: "no_pins_left" });
  });

  it("applyRotations chains seq 1 -> seq 2 even when signed by the newly rotated key and ignores invalid entries", () => {
    const caA = makeCaKey();
    const caB = makeCaKey();
    const caC = makeCaKey();
    const rogue = makeCaKey();

    const profile = {
      serverId,
      pins: [pinEntry(caA.pin)],
      backupPins: [],
      rotationSeq: 0,
    };

    const r1 = signStmt(caA, {
      v: 1,
      serverId,
      seq: 1,
      addPins: [caB.pin],
      backupPins: [],
      removePins: [],
      notBefore: nowSec - 60,
      notAfter: null,
    });
    const r2 = signStmt(caB, {
      v: 1,
      serverId,
      seq: 2,
      addPins: [caC.pin],
      backupPins: [],
      removePins: [caA.pin],
      notBefore: nowSec - 60,
      notAfter: nowSec + 86_400,
    });
    const bad = signStmt(rogue, {
      v: 1,
      serverId,
      seq: 3,
      addPins: [rogue.pin],
      backupPins: [],
      removePins: [],
      notBefore: nowSec - 60,
      notAfter: null,
    });

    const out = applyRotations(profile, [r2, bad, r1], nowMs);
    expect(out.applied).toEqual([1, 2]);
    expect(out.profile.rotationSeq).toBe(2);
    expect(out.profile.pins.map((p) => p.sha256)).toContain(caB.pin);
    expect(out.profile.pins.map((p) => p.sha256)).toContain(caC.pin);
    expect(out.rejected.length).toBe(1);
  });
});
