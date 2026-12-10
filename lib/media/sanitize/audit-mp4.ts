/**
 * Phase 2 round 7: independent check of a sanitized MP4 before it is encrypted (fail closed).
 * Returns the problems found; an empty list means it may be sent.
 */
import type { RandomAccessFile } from "../random-access-file";

import { latin1 } from "./bytes";
import { MP4_DROP, MP4_KEEP_HANDLERS, MP4_MAX_MOOV_BYTES, MP4_TIMED, handlerType, parseBoxes, readTimes, walkTopLevel, type Box } from "./mp4";
import { MetadataStripError } from "./errors";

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
    if (box.type === "trak") {
      const h = handlerType(buf, box);
      if (!h || !MP4_KEEP_HANDLERS.has(h)) problems.push(`track type ${h ?? "unknown"}`);
    }
    box.children?.forEach(visit);
  };
  tree.forEach(visit);
  const text = latin1(buf);
  for (const m of MP4_FORBIDDEN_MARKERS) if (text.includes(m)) problems.push(`marker ${JSON.stringify(m)}`);
  return [...new Set(problems)];
}
