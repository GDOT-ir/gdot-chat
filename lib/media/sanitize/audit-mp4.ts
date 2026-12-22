/**
 * Phase 2 round 7 + FEAT-10 (Option 3): independent audit of a sanitized MP4/MOV file.
 * Runs after sanitizeMp4; any finding refuses the send (D9 = fail closed).
 */
import type { RandomAccessFile } from "../random-access-file";

import { latin1 } from "./bytes";
import { MetadataStripError } from "./errors";
import {
  type Box,
  findChild,
  handlerType,
  hdlrHasName,
  MP4_DROP,
  MP4_KEEP_HANDLERS,
  MP4_MAX_MOOV_BYTES,
  MP4_TIMED,
  parseBoxes,
  readTimes,
  trackSampleChunks,
  walkTopLevel,
} from "./mp4";
import { auditVideoSampleSei, auditVideoStsd } from "./mp4-sei";

/** ASCII markers of location / device / editing metadata that must not appear in the headers. */
export const MP4_FORBIDDEN_MARKERS = [
  "\xa9xyz",
  "\xa9mak",
  "\xa9mod",
  "\xa9swr",
  "\xa9day",
  "\xa9too",
  "loci",
  "com.apple.quicktime",
  "com.android",
  "XMP_",
  "<x:xmpmeta",
  "udta",
];

export async function auditMp4(file: RandomAccessFile): Promise<string[]> {
  const problems: string[] = [];
  let walk;
  try {
    walk = await walkTopLevel(file);
  } catch (e) {
    return [e instanceof MetadataStripError ? e.reason : "unreadable"];
  }
  if (walk.trailer !== null) problems.push("bytes after the last box");
  for (const b of walk.boxes) {
    if (b.type !== "ftyp" && b.type !== "moov" && b.type !== "mdat") problems.push(`top-level ${b.type}`);
  }
  const moovs = walk.boxes.filter((b) => b.type === "moov");
  const mdats = walk.boxes.filter((b) => b.type === "mdat");
  if (moovs.length !== 1) return [...problems, "expected one moov"];
  const mb = moovs[0]!;
  if (mb.size > MP4_MAX_MOOV_BYTES) return [...problems, "moov too large"];
  const buf = await file.read(mb.start, mb.size);
  let tree: Box[];
  try {
    tree = parseBoxes(buf, 0, buf.length);
  } catch (e) {
    return [...problems, e instanceof MetadataStripError ? e.reason : "bad moov"];
  }

  const videoTracks: Box[] = [];
  const visit = (box: Box) => {
    if (MP4_DROP.has(box.type)) problems.push(`box ${box.type}`);
    if (MP4_TIMED.has(box.type)) {
      try {
        const [c, m] = readTimes(buf, box);
        if (c !== 0 || m !== 0) problems.push(`${box.type} has a date`);
      } catch {
        problems.push(`bad ${box.type}`);
      }
    }
    if (box.type === "hdlr") {
      try {
        if (hdlrHasName(buf, box)) problems.push("hdlr has a name");
      } catch {
        problems.push("bad hdlr");
      }
    }
    if (box.type === "trak") {
      const h = handlerType(buf, box);
      if (!h || !MP4_KEEP_HANDLERS.has(h)) problems.push(`track type ${h ?? "unknown"}`);
      if (h === "vide") videoTracks.push(box);
    }
    box.children?.forEach(visit);
  };
  tree.forEach(visit);

  // Audit visual stsd compressorname, avcC/hvcC SEI, and H.264/HEVC video samples in mdat.
  for (const trak of videoTracks) {
    const stbl = findChild(trak, "mdia", "minf", "stbl");
    if (!stbl) continue;
    const stsd = findChild(stbl, "stsd");
    if (!stsd) continue;
    const stsdAudit = auditVideoStsd(buf, stsd);
    problems.push(...stsdAudit.problems);
    if (stsdAudit.entries.size === 0) continue;

    let chunks;
    try {
      chunks = trackSampleChunks(buf, stbl).chunks;
    } catch {
      problems.push("bad video sample tables");
      continue;
    }
    for (const chunk of chunks) {
      const cfg = stsdAudit.entries.get(chunk.sampleDescriptionIndex);
      if (!cfg) continue;
      let chunkLen = 0;
      for (const s of chunk.sampleSizes) chunkLen += s;
      if (chunkLen === 0) continue;
      const inMdat = mdats.some(
        (d) => chunk.offset >= d.start + d.header && chunk.offset + chunkLen <= d.start + d.size,
      );
      if (!inMdat) {
        problems.push("video chunk outside media data");
        break;
      }
      const chunkBytes = await file.read(chunk.offset, chunkLen);
      if (chunkBytes.length !== chunkLen) {
        problems.push("truncated video chunk");
        break;
      }
      let sOff = 0;
      for (const sLen of chunk.sampleSizes) {
        const err = auditVideoSampleSei(chunkBytes.subarray(sOff, sOff + sLen), cfg.codec, cfg.nalLengthSize);
        if (err) problems.push(err);
        sOff += sLen;
      }
    }
  }

  const text = latin1(buf);
  for (const m of MP4_FORBIDDEN_MARKERS) if (text.includes(m)) problems.push(`marker ${JSON.stringify(m)}`);
  return [...new Set(problems)];
}
