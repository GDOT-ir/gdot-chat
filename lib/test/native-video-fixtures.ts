/** Tiny two-frame videos and AAC audio encoded by FFmpeg; only synthetic content. */
import { randomUUID } from "node:crypto";

import { box } from "./media-fixtures";

const encodedData: Record<"avc" | "hevc" | "audio", string> = {
  avc: ["AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAAIZnJlZQAAAvJtZGF0AAACrQYF//+p3EXpvebZSLeWLNgg2SPu73gy", "NjQgLSBjb3JlIDE2NCByMzEwOCAzMWUxOWY5IC0gSC4yNjQvTVBFRy00IEFWQyBjb2RlYyAtIENvcHlsZWZ0IDIwMDMtMjAyMyAt", "IGh0dHA6Ly93d3cudmlkZW9sYW4ub3JnL3gyNjQuaHRtbCAtIG9wdGlvbnM6IGNhYmFjPTEgcmVmPTMgZGVibG9jaz0xOjA6MCBh", "bmFseXNlPTB4MzoweDExMyBtZT1oZXggc3VibWU9NyBwc3k9MSBwc3lfcmQ9MS4wMDowLjAwIG1peGVkX3JlZj0xIG1lX3Jhbmdl", "PTE2IGNocm9tYV9tZT0xIHRyZWxsaXM9MSA4eDhkY3Q9MSBjcW09MCBkZWFkem9uZT0yMSwxMSBmYXN0X3Bza2lwPTEgY2hyb21h", "X3FwX29mZnNldD0tMiB0aHJlYWRzPTIgbG9va2FoZWFkX3RocmVhZHM9MSBzbGljZWRfdGhyZWFkcz0wIG5yPTAgZGVjaW1hdGU9", "MSBpbnRlcmxhY2VkPTAgYmx1cmF5X2NvbXBhdD0wIGNvbnN0cmFpbmVkX2ludHJhPTAgYmZyYW1lcz0zIGJfcHlyYW1pZD0yIGJf", "YWRhcHQ9MSBiX2JpYXM9MCBkaXJlY3Q9MSB3ZWlnaHRiPTEgb3Blbl9nb3A9MCB3ZWlnaHRwPTIga2V5aW50PTI1MCBrZXlpbnRf", "bWluPTUgc2NlbmVjdXQ9NDAgaW50cmFfcmVmcmVzaD0wIHJjX2xvb2thaGVhZD00MCByYz1jcmYgbWJ0cmVlPTEgY3JmPTIzLjAg", "cWNvbXA9MC42MCBxcG1pbj0wIHFwbWF4PTY5IHFwc3RlcD00IGlwX3JhdGlvPTEuNDAgYXE9MToxLjAwAIAAAAAnZYiEABD//ubA", "+ZZaIeOAUIdrhk60i5SXikjqwoiXld3s2hvheG3hAAAACkGaIWxD//6pnTQAAAMxbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD", "6AAAAZAAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "AAAAAAAAAAAAAgAAAlx0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAAZAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAA", "AAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAEAAAABAAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAGQAAAAAAABAAAAAAHU", "bWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAoAAAAEABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hh", "bmRsZXIAAAABf21pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAT9z", "dGJsAAAAv3N0c2QAAAAAAAAAAQAAAK9hdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAEAAQABIAAAASAAAAAAAAAABFUxhdmM2", "MS4xOS4xMDEgbGlieDI2NAAAAAAAAAAAAAAAGP//AAAANWF2Y0MBZAAK/+EAGGdkAAqs2UQmwEQAAAMABAAAAwAoPEiWWAEABmjr", "48siwP34+AAAAAAQcGFzcAAAAAEAAAABAAAAFGJ0cnQAAAAAAAA6SAAAAAAAAAAYc3R0cwAAAAAAAAABAAAAAgAACAAAAAAUc3Rz", "cwAAAAAAAAABAAAAAQAAABxzdHNjAAAAAAAAAAEAAAABAAAAAgAAAAEAAAAcc3RzegAAAAAAAAAAAAAAAgAAAtwAAAAOAAAAFHN0", "Y28AAAAAAAAAAQAAADAAAABhdWR0YQAAAFltZXRhAAAAAAAAACFoZGxyAAAAAAAAAABtZGlyYXBwbAAAAAAAAAAAAAAAACxpbHN0", "AAAAJKl0b28AAAAcZGF0YQAAAAEAAAAATGF2ZjYxLjcuMTAz"].join(""),
  hevc: ["AAAAHGZ0eXBpc29tAAACAGlzb21pc28ybXA0MQAAAAhmcmVlAAAALm1kYXQAAAAUKAGvJvpVRP/8Ig/9NKIdw70p+eAAAAAKAgHQ", "CX4Qxkz5AgAADJttb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAAPoAAABkAABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAA", "AAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAALxnRyYWsAAABcdGtoZAAAAAMAAAAAAAAA", "AAAAAAEAAAAAAAABkAAAAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAQAAAAEAAAAAA", "ACRlZHRzAAAAHGVsc3QAAAAAAAAAAQAAAZAAAAAAAAEAAAAACz5tZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAACgAAAAQAFXEAAAA", "AAAtaGRscgAAAAAAAAAAdmlkZQAAAAAAAAAAAAAAAFZpZGVvSGFuZGxlcgAAAArpbWluZgAAABR2bWhkAAAAAQAAAAAAAAAAAAAA", "JGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAAKqXN0YmwAAAopc3RzZAAAAAAAAAABAAAKGWh2YzEAAAAAAAAAAQAA", "AAAAAAAAAAAAAAAAAAAAQABAAEgAAABIAAAAAAAAAAEVTGF2YzYxLjE5LjEwMSBsaWJ4MjY1AAAAAAAAAAAAAAAY//8AAAmVaHZj", "QwEBYAAAAJAAAAAAAB7wAPz9+PgAAA8EoAABABhAAQwB//8BYAAAAwCQAAADAAADAB6VmAmhAAEAKUIBAQFgAAADAJAAAAMAAAMA", "HqAggQWWVmkkyvAWgIAAAAMAgAAAAwKEogABAAdEAcFytCJAJwABCRpOAQX///////////8VLKLeCbUXR9u7VaT+f8L8TngyNjUg", "KGJ1aWxkIDIxNSkgLSA0LjErMS0xZDExN2JlOltMaW51eF1bR0NDIDE0LjIuMF1bNjQgYml0XSA4Yml0KzEwYml0KzEyYml0IC0g", "SC4yNjUvSEVWQyBjb2RlYyAtIENvcHlyaWdodCAyMDEzLTIwMTggKGMpIE11bHRpY29yZXdhcmUsIEluYyAtIGh0dHA6Ly94MjY1", "Lm9yZyAtIG9wdGlvbnM6IGNwdWlkPTExMTEwMzkgZnJhbWUtdGhyZWFkcz0xIG51bWEtcG9vbHM9bm9uZSBuby13cHAgbm8tcG1v", "ZGUgbm8tcG1lIG5vLXBzbnIgbm8tc3NpbSBsb2ctbGV2ZWw9MCBiaXRkZXB0aD04IGlucHV0LWNzcD0xIGZwcz01LzEgaW5wdXQt", "cmVzPTY0eDY0IGludGVybGFjZT0wIHRvdGFsLWZyYW1lcz0wIGxldmVsLWlkYz0wIGhpZ2gtdGllcj0xIHVoZC1iZD0wIHJlZj0z", "IG5vLWFsbG93LW5vbi1jb25mb3JtYW5jZSBuby1yZXBlYXQtaGVhZGVycyBhbm5leGIgbm8tYXVkIG5vLWVvYiBuby1lb3Mgbm8t", "aHJkIGluZm8gaGFzaD0wIHRlbXBvcmFsLWxheWVycz0wIG9wZW4tZ29wIG1pbi1rZXlpbnQ9NSBrZXlpbnQ9MjUwIGdvcC1sb29r", "YWhlYWQ9MCBiZnJhbWVzPTQgYi1hZGFwdD0yIGItcHlyYW1pZCBiZnJhbWUtYmlhcz0wIHJjLWxvb2thaGVhZD0yMCBsb29rYWhl", "YWQtc2xpY2VzPTAgc2NlbmVjdXQ9NDAgbm8taGlzdC1zY2VuZWN1dCByYWRsPTAgbm8tc3BsaWNlIG5vLWludHJhLXJlZnJlc2gg", "Y3R1PTY0IG1pbi1jdS1zaXplPTggbm8tcmVjdCBuby1hbXAgbWF4LXR1LXNpemU9MzIgdHUtaW50ZXItZGVwdGg9MSB0dS1pbnRy", "YS1kZXB0aD0xIGxpbWl0LXR1PTAgcmRvcS1sZXZlbD0wIGR5bmFtaWMtcmQ9MC4wMCBuby1zc2ltLXJkIHNpZ25oaWRlIG5vLXRz", "a2lwIG5yLWludHJhPTAgbnItaW50ZXI9MCBuby1jb25zdHJhaW5lZC1pbnRyYSBzdHJvbmctaW50cmEtc21vb3RoaW5nIG1heC1t", "ZXJnZT0zIGxpbWl0LXJlZnM9MSBuby1saW1pdC1tb2RlcyBtZT0xIHN1Ym1lPTIgbWVyYW5nZT01NyB0ZW1wb3JhbC1tdnAgbm8t", "ZnJhbWUtZHVwIG5vLWhtZSB3ZWlnaHRwIG5vLXdlaWdodGIgbm8tYW5hbHl6ZS1zcmMtcGljcyBkZWJsb2NrPTA6MCBzYW8gbm8t", "c2FvLW5vbi1kZWJsb2NrIHJkPTMgc2VsZWN0aXZlLXNhbz00IGVhcmx5LXNraXAgcnNraXAgbm8tZmFzdC1pbnRyYSBuby10c2tp", "cC1mYXN0IG5vLWN1LWxvc3NsZXNzIGItaW50cmEgbm8tc3BsaXRyZC1za2lwIHJkcGVuYWx0eT0wIHBzeS1yZD0yLjAwIHBzeS1y", "ZG9xPTAuMDAgbm8tcmQtcmVmaW5lIG5vLWxvc3NsZXNzIGNicXBvZmZzPTAgY3JxcG9mZnM9MCByYz1jcmYgY3JmPTI4LjAgcWNv", "bXA9MC42MCBxcHN0ZXA9NCBzdGF0cy13cml0ZT0wIHN0YXRzLXJlYWQ9MCBpcHJhdGlvPTEuNDAgcGJyYXRpbz0xLjMwIGFxLW1v", "ZGU9MiBhcS1zdHJlbmd0aD0xLjAwIGN1dHJlZSB6b25lLWNvdW50PTAgbm8tc3RyaWN0LWNiciBxZy1zaXplPTMyIG5vLXJjLWdy", "YWluIHFwbWF4PTY5IHFwbWluPTAgbm8tY29uc3QtdmJ2IHNhcj0xIG92ZXJzY2FuPTAgdmlkZW9mb3JtYXQ9NSByYW5nZT0wIGNv", "bG9ycHJpbT0yIHRyYW5zZmVyPTIgY29sb3JtYXRyaXg9MiBjaHJvbWFsb2M9MCBkaXNwbGF5LXdpbmRvdz0wIGNsbD0wLDAgbWlu", "LWx1bWE9MCBtYXgtbHVtYT0yNTUgbG9nMi1tYXgtcG9jLWxzYj04IHZ1aS10aW1pbmctaW5mbyB2dWktaHJkLWluZm8gc2xpY2Vz", "PTEgbm8tb3B0LXFwLXBwcyBuby1vcHQtcmVmLWxpc3QtbGVuZ3RoLXBwcyBuby1tdWx0aS1wYXNzLW9wdC1ycHMgc2NlbmVjdXQt", "Ymlhcz0wLjA1IG5vLW9wdC1jdS1kZWx0YS1xcCBuby1hcS1tb3Rpb24gbm8taGRyMTAgbm8taGRyMTAtb3B0IG5vLWRoZHIxMC1v", "cHQgbm8taWRyLXJlY292ZXJ5LXNlaSBhbmFseXNpcy1yZXVzZS1sZXZlbD0wIGFuYWx5c2lzLXNhdmUtcmV1c2UtbGV2ZWw9MCBh", "bmFseXNpcy1sb2FkLXJldXNlLWxldmVsPTAgc2NhbGUtZmFjdG9yPTAgcmVmaW5lLWludHJhPTAgcmVmaW5lLWludGVyPTAgcmVm", "aW5lLW12PTEgcmVmaW5lLWN0dS1kaXN0b3J0aW9uPTAgbm8tbGltaXQtc2FvIGN0dS1pbmZvPTAgbm8tbG93cGFzcy1kY3QgcmVm", "aW5lLWFuYWx5c2lzLXR5cGU9MCBjb3B5LXBpYz0xIG1heC1hdXNpemUtZmFjdG9yPTEuMCBuby1keW5hbWljLXJlZmluZSBuby1z", "aW5nbGUtc2VpIG5vLWhldmMtYXEgbm8tc3Z0IG5vLWZpZWxkIHFwLWFkYXB0YXRpb24tcmFuZ2U9MS4wMCBzY2VuZWN1dC1hd2Fy", "ZS1xcD0wY29uZm9ybWFuY2Utd2luZG93LW9mZnNldHMgcmlnaHQ9MCBib3R0b209MCBkZWNvZGVyLW1heC1yYXRlPTAgbm8tdmJ2", "LWxpdmUtbXVsdGktcGFzcyBuby1tY3N0ZiBuby1zYnJjIG5vLWZyYW1lLXJjgAAAAApmaWVsAQAAAAAQcGFzcAAAAAEAAAABAAAA", "FGJ0cnQAAAAAAAAC+AAAAAAAAAAYc3R0cwAAAAAAAAABAAAAAgAACAAAAAAUc3RzcwAAAAAAAAABAAAAAQAAABxzdHNjAAAAAAAA", "AAEAAAABAAAAAgAAAAEAAAAcc3RzegAAAAAAAAAAAAAAAgAAABgAAAAOAAAAFHN0Y28AAAAAAAAAAQAAACwAAABhdWR0YQAAAFlt", "ZXRhAAAAAAAAACFoZGxyAAAAAAAAAABtZGlyYXBwbAAAAAAAAAAAAAAAACxpbHN0AAAAJKl0b28AAAAcZGF0YQAAAAEAAAAATGF2", "ZjYxLjcuMTAz"].join(""),
  audio: ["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"].join(""),
};

type BufferList = (Uint8Array | string)[];
export function joinBytes(...parts: BufferList): Uint8Array {
  const arrays = parts.map((p) => (typeof p === "string" ? Buffer.from(p, "latin1") : Buffer.from(p)));
  return new Uint8Array(Buffer.concat(arrays));
}
function n32(n: number): Uint8Array {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return new Uint8Array(b);
}

type Node = { type: string; body: Uint8Array; children?: Node[]; wide?: boolean };
const containers = new Set(["moov", "trak", "mdia", "minf", "stbl", "edts", "dinf"]);

function parse(bytes: Uint8Array, start = 0, end = bytes.length): Node[] {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: Node[] = [];
  for (let p = start; p < end; ) {
    const short = b.readUInt32BE(p);
    const type = b.toString("latin1", p + 4, p + 8);
    const header = short === 1 ? 16 : 8;
    const size = short === 1 ? Number(b.readBigUInt64BE(p + 8)) : short;
    if (size < header || p + size > end) throw new Error("Invalid fixture box");
    const body = new Uint8Array(b.subarray(p + header, p + size));
    out.push({
      type,
      body,
      wide: short === 1,
      ...(containers.has(type) ? { children: parse(bytes, p + header, p + size) } : {}),
    });
    p += size;
  }
  return out;
}

function serialize(n: Node): Uint8Array {
  const body = n.children ? joinBytes(...n.children.map(serialize)) : n.body;
  if (n.wide) {
    const size = Buffer.alloc(8);
    size.writeBigUInt64BE(BigInt(body.length + 16));
    return joinBytes(n32(1), n.type, new Uint8Array(size), body);
  }
  return box(n.type, body);
}

function find(nodes: Node[], type: string): Node | undefined {
  for (const n of nodes) {
    if (n.type === type) return n;
    const child = n.children ? find(n.children, type) : undefined;
    if (child) return child;
  }
  return undefined;
}

export type VideoVariant = {
  codec?: "avc" | "hevc" | "audio";
  moovFirst?: boolean;
  wideMdat?: boolean;
  co64?: boolean;
};

export type VideoFixture = {
  bytes: Uint8Array;
  markers: string[];
  /** Encoded frame data without the injected private SEI. */
  originalSamples: Uint8Array[];
  privateDate: number;
};

export function uniqueMarker(prefix = "private"): string {
  return prefix + "-" + randomUUID();
}


export function encodedBytes(codec: "avc" | "hevc" | "audio"): Uint8Array {
  return new Uint8Array(Buffer.from(encodedData[codec], "base64"));
}

export function sampleData(bytes: Uint8Array): Uint8Array[] {
  const b = Buffer.from(bytes);
  const nodes = parse(b);
  const stbl = find(nodes, "stbl")!;
  const stsz = Buffer.from(find([stbl], "stsz")!.body);
  const offsets = find([stbl], "stco") ?? find([stbl], "co64")!;
  const co = Buffer.from(offsets.body);
  // The synthetic encoded clips each contain a single chunk holding every sample.
  let offset = offsets.type === "co64" ? Number(co.readBigUInt64BE(8)) : co.readUInt32BE(8);
  const fixed = stsz.readUInt32BE(4);
  const count = stsz.readUInt32BE(8);
  const out: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    const size = fixed || stsz.readUInt32BE(12 + i * 4);
    out.push(new Uint8Array(b.subarray(offset, offset + size)));
    offset += size;
  }
  return out;
}

export function makeVideo(opts: VideoVariant = {}): VideoFixture {
  const codec = opts.codec ?? "avc";
  const source = encodedBytes(codec);
  const nodes = parse(source);
  const ftyp = find(nodes, "ftyp")!;
  const moov = find(nodes, "moov")!;
  const stbl = find([moov], "stbl")!;
  const stsz = find([stbl], "stsz")!;
  const originalSamples = sampleData(source);

  const gps = "+35.6892+051.3890/" + uniqueMarker("gps");
  const device = uniqueMarker("device");
  const date = uniqueMarker("2024-05-06T07:08:09");
  const sei = uniqueMarker("sei");
  const privateDate = 3_700_000_000 + Math.floor(Math.random() * 100_000);
  const markers = codec === "audio" ? [gps, device, date] : [gps, device, date, sei];

  function dirty(n: Node): void {
    if (["mvhd", "tkhd", "mdhd"].includes(n.type)) {
      const b = Buffer.from(n.body);
      b.writeUInt32BE(privateDate, 4);
      b.writeUInt32BE(privateDate, 8);
      n.body = new Uint8Array(b);
    }
    n.children?.forEach(dirty);
  }
  dirty(moov);
  moov.children = moov.children!.filter((c) => c.type !== "udta" && c.type !== "meta");
  moov.children.push({
    type: "udta",
    body: joinBytes(box("\xa9xyz", gps), box("\xa9mak", device), box("\xa9day", date)),
  });

  const samples: Uint8Array[] = originalSamples.map((s) => new Uint8Array(s));
  if (codec !== "audio") {
    const payload = joinBytes(new Uint8Array(16).fill(7), sei);
    const header = codec === "avc" ? new Uint8Array([0x06]) : new Uint8Array([39 << 1, 1]);
    const nal = joinBytes(header, new Uint8Array([5, payload.length]), payload, new Uint8Array([0x80]));
    const prefixed = joinBytes(n32(nal.length), nal);
    samples[0] = new Uint8Array(joinBytes(prefixed, originalSamples[0]!));
    const sizes = Buffer.from(stsz.body);
    if (sizes.readUInt32BE(4) !== 0) throw new Error("Expected variable-size encoded samples");
    sizes.writeUInt32BE(samples[0]!.length, 12);
    stsz.body = new Uint8Array(sizes);

    const stsd = find([stbl], "stsd")!;
    const body = Buffer.from(stsd.body);
    const compressor = Buffer.from(device.slice(0, 20), "latin1");
    body[16 + 42] = compressor.length;
    compressor.copy(body, 16 + 43);
    stsd.body = new Uint8Array(body);
  }

  const outputMdat: Node = { type: "mdat", body: joinBytes(...samples), wide: !!opts.wideMdat };
  const oldOffsets = find([stbl], "stco")!;
  const offsetTable: Node = { type: opts.co64 ? "co64" : "stco", body: new Uint8Array() };
  stbl.children = stbl.children!.map((c) => (c === oldOffsets ? offsetTable : c));
  const setOffset = (offset: number) => {
    if (opts.co64) {
      const b = Buffer.alloc(16);
      b.writeUInt32BE(1, 4);
      b.writeBigUInt64BE(BigInt(offset), 8);
      offsetTable.body = new Uint8Array(b);
    } else {
      offsetTable.body = joinBytes(n32(0), n32(1), n32(offset));
    }
  };
  setOffset(0);
  const ftypSize = serialize(ftyp).length;
  setOffset(ftypSize + (opts.moovFirst ? serialize(moov).length : 0) + (opts.wideMdat ? 16 : 8));
  const ordered = opts.moovFirst ? [ftyp, moov, outputMdat] : [ftyp, outputMdat, moov];
  return { bytes: joinBytes(...ordered.map(serialize)), markers, originalSamples, privateDate };
}

export function timingValues(bytes: Uint8Array): number[] {
  const out: number[] = [];
  const walk = (nodes: Node[]) => {
    for (const n of nodes) {
      if (["mvhd", "tkhd", "mdhd"].includes(n.type)) {
        const b = Buffer.from(n.body);
        out.push(b.readUInt32BE(4), b.readUInt32BE(8));
      }
      if (n.children) walk(n.children);
    }
  };
  walk(parse(bytes));
  return out;
}

export function unsupportedVideos(video: Uint8Array): { name: string; bytes: Uint8Array; mimeType: string }[] {
  const nodes = parse(video);
  const moov = find(nodes, "moov")!;
  const fragmented = makeFragmented(moov, find(nodes, "ftyp")!);
  return [
    {
      name: "WebM",
      bytes: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]),
      mimeType: "video/webm",
    },
    { name: "WebM disguised as MP4", bytes: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8]), mimeType: "video/mp4" },
    { name: "fragmented MP4", bytes: fragmented, mimeType: "video/mp4" },
    { name: "truncated MP4", bytes: video.slice(0, video.length - 17), mimeType: "video/mp4" },
  ];
}

function makeFragmented(moov: Node, ftyp: Node): Uint8Array {
  const fragmentedMoov: Node = {
    ...moov,
    children: [...moov.children!, { type: "mvex", body: box("mehd", new Uint8Array(8)) }],
  };
  return joinBytes(serialize(ftyp), serialize(fragmentedMoov), box("moof", box("mfhd", new Uint8Array(8))), box("mdat", new Uint8Array([1, 2, 3])));
}
