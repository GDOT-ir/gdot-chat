import { DeviceListFormatError, MAX_SAFE } from "./types";

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

/** Lexicographic byte comparison (-1, 0, 1). */
export function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) throw new Error("invalid hex");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** RFC 4122 string → 16 bytes in string order. Accepts upper case, always canonicalises. */
export function uuidToBytes(uuid: string): Uint8Array {
  const u = uuid.toLowerCase();
  if (!UUID_RE.test(u)) throw new DeviceListFormatError("BAD_VALUE", `not a UUID: ${uuid}`);
  return hexToBytes(u.replace(/-/g, ""));
}

export function bytesToUuid(b: Uint8Array): string {
  if (b.length !== 16) throw new Error("uuid must be 16 bytes");
  const h = bytesToHex(b);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function utf8(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

/** Overwrite secret bytes in place (best effort; JS cannot guarantee no copies exist). */
export function zeroize(...arrays: (Uint8Array | null | undefined)[]): void {
  for (const a of arrays) a?.fill(0);
}

/** Big-endian writer. */
export class ByteWriter {
  private chunks: Uint8Array[] = [];

  u8(v: number): this {
    this.chunks.push(Uint8Array.of(v & 0xff));
    return this;
  }

  u16(v: number): this {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setUint16(0, v, false);
    this.chunks.push(b);
    return this;
  }

  u32(v: number): this {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v, false);
    this.chunks.push(b);
    return this;
  }

  /** u64 restricted to the safe-integer range (caller validates). */
  u64(v: number): this {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, BigInt(v), false);
    this.chunks.push(b);
    return this;
  }

  i64(v: number): this {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigInt64(0, BigInt(v), false);
    this.chunks.push(b);
    return this;
  }

  bytes(b: Uint8Array): this {
    this.chunks.push(new Uint8Array(b));
    return this;
  }

  finish(): Uint8Array {
    return concatBytes(...this.chunks);
  }
}

/** Big-endian bounds-checked reader; every overrun is TRUNCATED. */
export class ByteReader {
  private off = 0;
  private readonly view: DataView;

  constructor(private readonly buf: Uint8Array) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  get offset(): number {
    return this.off;
  }

  get remaining(): number {
    return this.buf.length - this.off;
  }

  private need(n: number, what: string): void {
    if (this.remaining < n) {
      throw new DeviceListFormatError("TRUNCATED", `${what} needs ${n} bytes at offset ${this.off}`);
    }
  }

  u8(what: string): number {
    this.need(1, what);
    return this.view.getUint8(this.off++);
  }

  u16(what: string): number {
    this.need(2, what);
    const v = this.view.getUint16(this.off, false);
    this.off += 2;
    return v;
  }

  u32(what: string): number {
    this.need(4, what);
    const v = this.view.getUint32(this.off, false);
    this.off += 4;
    return v;
  }

  /** u64; values above 2^53-1 → BAD_VALUE. */
  u64(what: string): number {
    this.need(8, what);
    const v = this.view.getBigUint64(this.off, false);
    this.off += 8;
    if (v > BigInt(MAX_SAFE)) throw new DeviceListFormatError("BAD_VALUE", `${what} exceeds 2^53-1`);
    return Number(v);
  }

  /** i64; negative or above 2^53-1 → BAD_VALUE. */
  i64NonNegative(what: string): number {
    this.need(8, what);
    const v = this.view.getBigInt64(this.off, false);
    this.off += 8;
    if (v < 0n || v > BigInt(MAX_SAFE)) {
      throw new DeviceListFormatError("BAD_VALUE", `${what} out of range`);
    }
    return Number(v);
  }

  bytes(n: number, what: string): Uint8Array {
    this.need(n, what);
    const out = this.buf.slice(this.off, this.off + n);
    this.off += n;
    return out;
  }

  end(): void {
    if (this.remaining !== 0) {
      throw new DeviceListFormatError("TRAILING_BYTES", `${this.remaining} unexpected bytes`);
    }
  }
}
