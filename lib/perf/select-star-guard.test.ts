import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkOutboxMetadataDiscipline,
  checkQuarantineMetadataDiscipline,
  findSelectStarViolations,
  OUTBOX_STORE_REL_PATH,
  QUARANTINE_STORE_REL_PATH,
  scanDirectoryForSelectStar,
} from "./select-star-guard";

const REPO_ROOT = path.resolve(__dirname, "..", "..");

describe("PERF-36 / PERF-37 SELECT * ratchet guard (all of lib/, zero exceptions)", () => {
  it("zero SELECT * or SELECT alias.* queries remain anywhere under lib/ (excluding tests & migrations)", () => {
    expect(scanDirectoryForSelectStar(path.join(REPO_ROOT, "lib"), REPO_ROOT)).toEqual([]);
  });

  it("outbox-store and envelope-quarantine-store keep metadata scans free of sensitive payloads", () => {
    const outboxSrc = readFileSync(path.join(REPO_ROOT, OUTBOX_STORE_REL_PATH), "utf8");
    const quarantineSrc = readFileSync(path.join(REPO_ROOT, QUARANTINE_STORE_REL_PATH), "utf8");
    expect(checkOutboxMetadataDiscipline(outboxSrc)).toEqual([]);
    expect(checkQuarantineMetadataDiscipline(quarantineSrc)).toEqual([]);
  });

  it("catches SELECT *, SELECT alias.*, DISTINCT *, and case/whitespace variations", () => {
    expect(findSelectStarViolations("SELECT * FROM message_outbox", "f.ts")).toHaveLength(1);
    expect(findSelectStarViolations("select   g.* from local_groups g", "f.ts")).toHaveLength(1);
    expect(findSelectStarViolations("SELECT DISTINCT * FROM t", "f.ts")).toHaveLength(1);
    expect(findSelectStarViolations("// SELECT * FROM ignored_comment\nSELECT id FROM t", "f.ts")).toEqual([]);
    expect(findSelectStarViolations("/* SELECT * FROM ignored_block */ SELECT id FROM t", "f.ts")).toEqual([]);
  });

  it("catches sensitive columns leaking into metadata column lists", () => {
    const badOutbox = `
      const OUTBOX_META_COLUMNS = "client_message_id, plaintext";
      listPendingMetadataForPeerDevice
      listPendingMetadataForConversation
      listPendingGroupMetadata
      async trimConversation() { return 0; }
    `;
    const badQuarantine = `
      const QUARANTINE_META_COLUMNS = "id, ciphertext";
      listPendingMessageRequestMetadata
    `;
    expect(checkOutboxMetadataDiscipline(badOutbox)).toContain("OUTBOX_META_COLUMNS must not include plaintext");
    expect(checkQuarantineMetadataDiscipline(badQuarantine)).toContain("QUARANTINE_META_COLUMNS must not include ciphertext");
  });
});
