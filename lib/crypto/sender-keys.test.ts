import { gcm } from "@noble/ciphers/aes.js";
import { describe, expect, it } from "vitest";

import {
  createSendingSenderKeyState,
  decryptSenderKey,
  deriveMessageKeyForTests,
  encryptSenderKey,
  parseDistribution,
  parseDistributionMessage,
  parseSenderKeyCiphertext,
  parseSenderKeyCiphertextMessage,
  senderKeySignaturePayload,
  serializeDistribution,
  stateFromDistribution,
  toDistribution,
  verifySenderKeySignature,
  SenderKeyError,
  SENDER_KEY_PROTOCOL_VERSION,
  type SenderKeyCiphertextWire,
} from "./sender-keys";
import { getSignalCurve } from "./init-signal";
import { bytesToBase64, textToBytes, bytesToText } from "./encoding";

function uid() {
  return crypto.randomUUID();
}

describe("sender-keys v2 (signed)", () => {
  it("round-trips encrypt/decrypt with ratchet advance", async () => {
    const sending = await createSendingSenderKeyState(42);
    const dist = toDistribution(uid(), uid(), uid(), sending);
    const receiving = stateFromDistribution(dist);
    expect(receiving.signingPrivateKey).toBeNull();

    const msg = textToBytes(`hello_${uid().slice(0, 8)}`);
    const { wire, nextState } = await encryptSenderKey(sending, msg);
    expect(wire.v).toBe(SENDER_KEY_PROTOCOL_VERSION);
    expect(nextState.iteration).toBe(1);

    const dec = await decryptSenderKey(receiving, wire);
    expect(bytesToText(dec.plaintext)).toBe(bytesToText(msg));
    expect(dec.nextState.iteration).toBe(1);
  });

  it("catches up out-of-order iterations; replays are rejected", async () => {
    let sending = await createSendingSenderKeyState();
    const receiving = stateFromDistribution(toDistribution("g", "u", "d", sending));
    const wires: SenderKeyCiphertextWire[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await encryptSenderKey(sending, textToBytes(`m${i}`));
      sending = r.nextState;
      wires.push(r.wire);
    }
    const last = await decryptSenderKey(receiving, wires[2]!);
    expect(bytesToText(last.plaintext)).toBe("m2");
    expect(last.nextState.iteration).toBe(3);
    await expect(decryptSenderKey(last.nextState, wires[0]!)).rejects.toBeInstanceOf(
      SenderKeyError,
    );
  });

  it("distribution carries only the PUBLIC signing key", async () => {
    const state = await createSendingSenderKeyState();
    expect(state.signingPrivateKey).not.toBeNull();
    const json = serializeDistribution(toDistribution(uid(), uid(), uid(), state));
    const wire = JSON.parse(json) as Record<string, unknown>;
    expect(wire.v).toBe(2);
    expect(wire).not.toHaveProperty("macKeyB64");
    expect(json).not.toContain(bytesToBase64(state.signingPrivateKey!));
    expect(wire.signingPublicKeyB64).toBe(bytesToBase64(state.signingPublicKey));
  });

  it("serialize/parse distribution preserves keys", async () => {
    const state = await createSendingSenderKeyState();
    const d = toDistribution(uid(), uid(), uid(), state);
    expect(parseDistribution(serializeDistribution(d))).toEqual(d);
  });

  it("rejects a tampered signature", async () => {
    const sending = await createSendingSenderKeyState();
    const receiving = stateFromDistribution(toDistribution("g", "u", "d", sending));
    const { wire } = await encryptSenderKey(sending, textToBytes("x"));
    const sig = Uint8Array.from(Buffer.from(wire.signatureB64, "base64"));
    sig[5] ^= 0x01;
    await expect(
      decryptSenderKey(receiving, { ...wire, signatureB64: bytesToBase64(sig) }),
    ).rejects.toMatchObject({ code: "BAD_SIGNATURE" });
  });

  it("rejects tampered ciphertext / iteration / keyId binding", async () => {
    const sending = await createSendingSenderKeyState(7);
    const receiving = stateFromDistribution(toDistribution("g", "u", "d", sending));
    const { wire } = await encryptSenderKey(sending, textToBytes("bound"));
    const ct = Uint8Array.from(Buffer.from(wire.ciphertextB64, "base64"));
    ct[0] ^= 0xff;
    await expect(
      decryptSenderKey(receiving, { ...wire, ciphertextB64: bytesToBase64(ct) }),
    ).rejects.toMatchObject({ code: "BAD_SIGNATURE" });
    await expect(
      decryptSenderKey(receiving, { ...wire, iteration: wire.iteration + 1 }),
    ).rejects.toMatchObject({ code: "BAD_SIGNATURE" });
  });

  it("a member holding the chain key cannot forge a message (no signing key)", async () => {
    const alice = await createSendingSenderKeyState();
    const dist = toDistribution("g", "alice", "alice-dev", alice);
    // Mallory and Bob both received Alice's distribution.
    const malloryView = stateFromDistribution(dist);
    const bobView = stateFromDistribution(dist);

    // Mallory derives the right AES key for the next iteration...
    const iteration = 0;
    const messageKey = deriveMessageKeyForTests(malloryView, iteration);
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = gcm(messageKey, nonce).encrypt(textToBytes("forged as alice"));
    // ...and signs with her OWN key (she doesn't have Alice's private key).
    const mallorySigning = (await getSignalCurve()).generateKeyPair();
    const sig = new Uint8Array(
      (await getSignalCurve()).calculateSignature(
        mallorySigning.privKey,
        senderKeySignaturePayload(alice.keyId, iteration, nonce, ciphertext).buffer as ArrayBuffer,
      ),
    );
    const forged: SenderKeyCiphertextWire = {
      v: 2,
      keyId: alice.keyId,
      iteration,
      nonceB64: bytesToBase64(nonce),
      ciphertextB64: bytesToBase64(ciphertext),
      signatureB64: bytesToBase64(sig),
    };
    await expect(decryptSenderKey(bobView, forged)).rejects.toMatchObject({
      code: "BAD_SIGNATURE",
    });
    // Unsigned variant is not even parseable as v2.
    const { signatureB64: _drop, ...unsigned } = forged;
    expect(parseSenderKeyCiphertext(JSON.stringify(unsigned))).toBeNull();

    // The genuine message still decrypts for Bob.
    const real = await encryptSenderKey(alice, textToBytes("real alice"));
    expect(bytesToText((await decryptSenderKey(bobView, real.wire)).plaintext)).toBe(
      "real alice",
    );
  });

  it("verifySenderKeySignature is true only for valid signatures (libsignal inverted bool)", async () => {
    const curve = await getSignalCurve();
    const kp = curve.generateKeyPair();
    const payload = textToBytes("payload");
    const sig = new Uint8Array(
      curve.calculateSignature(kp.privKey, payload.buffer as ArrayBuffer),
    );
    expect(await verifySenderKeySignature(new Uint8Array(kp.pubKey), payload, sig)).toBe(true);
    const other = curve.generateKeyPair();
    expect(await verifySenderKeySignature(new Uint8Array(other.pubKey), payload, sig)).toBe(
      false,
    );
    expect(
      await verifySenderKeySignature(new Uint8Array(kp.pubKey), textToBytes("other"), sig),
    ).toBe(false);
    expect(
      await verifySenderKeySignature(new Uint8Array(kp.pubKey), payload, sig.slice(0, 63)),
    ).toBe(false);
  });

  it("legacy v1 (shared-MAC) distributions and ciphertexts are classified unsupported", () => {
    const legacyDist = JSON.stringify({
      v: 1,
      t: "sender_key_distribution",
      groupId: "g",
      senderUserId: "u",
      senderDeviceId: "d",
      keyId: 1,
      iteration: 0,
      chainKeyB64: bytesToBase64(new Uint8Array(32)),
      macKeyB64: bytesToBase64(new Uint8Array(32)),
    });
    expect(parseDistributionMessage(legacyDist)).toEqual({ kind: "unsupported", version: 1 });
    expect(parseDistribution(legacyDist)).toBeNull();
    const legacyCt = JSON.stringify({
      v: 1,
      keyId: 1,
      iteration: 0,
      ciphertextB64: "AA==",
      macB64: "AA==",
      nonceB64: "AA==",
    });
    expect(parseSenderKeyCiphertextMessage(legacyCt)).toEqual({
      kind: "unsupported",
      version: 1,
    });
    expect(parseDistributionMessage("hello")).toBeNull();
    expect(parseDistributionMessage(JSON.stringify({ t: "text" }))).toBeNull();
  });

  it("receive-only state cannot encrypt", async () => {
    const sending = await createSendingSenderKeyState();
    const receiving = stateFromDistribution(toDistribution("g", "u", "d", sending));
    await expect(encryptSenderKey(receiving, textToBytes("x"))).rejects.toMatchObject({
      code: "INTERNAL",
    });
  });
});
