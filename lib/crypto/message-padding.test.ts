import { describe, expect, it } from "vitest";
import { bytesToText, textToBytes } from "./encoding";
import {
  MESSAGE_PADDING_BUCKET_BYTES,
  MessagePaddingError,
  paddedMessageLength,
  padMessagePlaintext,
  unpadMessagePlaintext,
} from "./message-padding";

describe("1 KiB message plaintext padding", () => {
  it("uses 1024-byte buckets", () => {
    expect(MESSAGE_PADDING_BUCKET_BYTES).toBe(1024);
    expect(paddedMessageLength(0)).toBe(1024);
    expect(paddedMessageLength(1)).toBe(1024);
    expect(paddedMessageLength(1023)).toBe(1024);
    expect(paddedMessageLength(1024)).toBe(2048);
    expect(paddedMessageLength(2047)).toBe(2048);
    expect(paddedMessageLength(2048)).toBe(3072);
  });

  it("round-trips empty, short, Persian UTF-8, boundary, and max-length messages", () => {
    const samples = [
      "",
      "ok",
      "سلام دنیا! این یک پیام فارسی است.",
      "a".repeat(1023),
      "b".repeat(1024),
      "c".repeat(2047),
      "d".repeat(2048),
      "e".repeat(10_000),
    ];
    for (const text of samples) {
      const raw = textToBytes(text);
      const padded = padMessagePlaintext(raw);
      expect(padded.length % 1024).toBe(0);
      expect(padded.length).toBeGreaterThanOrEqual(1024);
      expect(padded[raw.length]).toBe(0x80);
      const unpadded = unpadMessagePlaintext(padded);
      expect(bytesToText(unpadded)).toBe(text);
    }
  });

  it("keeps maximum padded message well within server Relay MaxCiphertextBytes + SealedWrapperOverheadBytes (67,584 B)", () => {
    const maxTranscriptBytes = 48 * 1024;
    const paddedLen = paddedMessageLength(maxTranscriptBytes);
    expect(paddedLen).toBe(49 * 1024);
    // Server cap: 65,536 + 2,048 = 67,584 bytes
    expect(paddedLen + 1024).toBeLessThan(65_536 + 2_048);
  });

  it("strictly rejects non-bucket lengths", () => {
    const bad = new Uint8Array(512);
    bad[0] = 0x80;
    expect(() => unpadMessagePlaintext(bad)).toThrowError(MessagePaddingError);
    expect(() => unpadMessagePlaintext(new Uint8Array(0))).toThrowError(MessagePaddingError);
    expect(() => unpadMessagePlaintext(new Uint8Array(1025))).toThrowError(MessagePaddingError);
  });

  it("strictly rejects missing delimiter (all-zero buffer)", () => {
    const zeros = new Uint8Array(1024);
    try {
      unpadMessagePlaintext(zeros);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(MessagePaddingError);
      expect((e as MessagePaddingError).code).toBe("MISSING_DELIMITER");
    }
  });

  it("strictly rejects non-zero bytes in trailing padding", () => {
    const padded = padMessagePlaintext(textToBytes("hello"));
    padded[padded.length - 1] = 0x01;
    try {
      unpadMessagePlaintext(padded);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(MessagePaddingError);
      expect((e as MessagePaddingError).code).toBe("NON_ZERO_PADDING");
    }
  });

  it("strictly rejects non-canonical over-padded buckets", () => {
    const over = new Uint8Array(2048);
    over.set(textToBytes("short"), 0);
    over[5] = 0x80;
    try {
      unpadMessagePlaintext(over);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(MessagePaddingError);
      expect((e as MessagePaddingError).code).toBe("NON_CANONICAL_BUCKET");
    }
  });
});
