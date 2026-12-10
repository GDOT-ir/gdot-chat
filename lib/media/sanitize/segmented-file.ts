/**
 * A read-only RandomAccessFile made of pieces: bytes held in memory (rewritten headers) and
 * ranges of the original file (the media data), optionally with ranges blanked to zero.
 * The sanitized media is never written to disk as a second plaintext copy: encryption reads
 * straight through this view.
 */
import type { RandomAccessFile } from "../random-access-file";

export type Segment =
  | { kind: "bytes"; data: Uint8Array }
  | { kind: "range"; offset: number; length: number; zero?: { start: number; end: number }[] };

export class SegmentedFile implements RandomAccessFile {
  readonly size: number;
  private readonly starts: number[] = [];

  constructor(
    private readonly source: RandomAccessFile,
    private readonly segments: Segment[],
  ) {
    let pos = 0;
    for (const s of segments) {
      this.starts.push(pos);
      pos += s.kind === "bytes" ? s.data.length : s.length;
    }
    this.size = pos;
  }

  async read(offset: number, length: number): Promise<Uint8Array> {
    const end = Math.min(this.size, offset + length);
    if (offset >= end) return new Uint8Array(0);
    const out = new Uint8Array(end - offset);
    for (let i = 0; i < this.segments.length; i++) {
      const seg = this.segments[i]!;
      const segStart = this.starts[i]!;
      const segLen = seg.kind === "bytes" ? seg.data.length : seg.length;
      const a = Math.max(offset, segStart);
      const b = Math.min(end, segStart + segLen);
      if (a >= b) continue;
      if (seg.kind === "bytes") {
        out.set(seg.data.subarray(a - segStart, b - segStart), a - offset);
      } else {
        const chunk = await this.source.read(seg.offset + (a - segStart), b - a);
        if (chunk.length !== b - a) throw new Error("Media file changed while sending");
        for (const z of seg.zero ?? []) {
          // z is relative to the segment start
          const za = Math.max(z.start, a - segStart);
          const zb = Math.min(z.end, b - segStart);
          if (za < zb) chunk.fill(0, za - (a - segStart), zb - (a - segStart));
        }
        out.set(chunk, a - offset);
      }
    }
    return out;
  }

  async write(): Promise<void> {
    throw new Error("Sanitized media is read-only");
  }

  async close(): Promise<void> {
    await this.source.close();
  }
}

/** Reads a whole small file into memory. */
export async function readAll(file: RandomAccessFile, maxBytes: number): Promise<Uint8Array> {
  if (file.size > maxBytes) throw new RangeError("File too large");
  const out = new Uint8Array(file.size);
  const step = 1 << 20;
  for (let o = 0; o < file.size; o += step) {
    const part = await file.read(o, Math.min(step, file.size - o));
    out.set(part, o);
  }
  return out;
}
