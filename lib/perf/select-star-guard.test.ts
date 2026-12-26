import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkOutboxMetadataDiscipline,
  findSelectStarViolations,
  OUTBOX_STORE_REL_PATH,
} from "./select-star-guard";

const REPO_ROOT = path.resolve(__dirname, "..", "..");

describe("PERF-36 SELECT * ratchet guard (outbox-store)", () => {
  it("real lib/db/outbox-store.ts has zero SELECT * queries and keeps metadata scans plaintext-free", () => {
    const src = readFileSync(path.join(REPO_ROOT, OUTBOX_STORE_REL_PATH), "utf8");
    expect(findSelectStarViolations(src, OUTBOX_STORE_REL_PATH)).toEqual([]);
    expect(checkOutboxMetadataDiscipline(src)).toEqual([]);
  });

  it("catches SELECT *, SELECT alias.*, DISTINCT *, and case/whitespace variations", () => {
    expect(findSelectStarViolations("SELECT * FROM message_outbox", "f.ts")).toHaveLength(1);
    expect(findSelectStarViolations("select   m.* from message_outbox m", "f.ts")).toHaveLength(1);
    expect(findSelectStarViolations("SELECT DISTINCT * FROM t", "f.ts")).toHaveLength(1);
    expect(findSelectStarViolations("// SELECT * FROM ignored_comment\nSELECT id FROM t", "f.ts")).toEqual([]);
    expect(findSelectStarViolations("/* SELECT * FROM ignored_block */ SELECT id FROM t", "f.ts")).toEqual([]);
  });

  it("catches OUTBOX_META_COLUMNS accidentally including plaintext", () => {
    const bad = `
      const OUTBOX_META_COLUMNS = "client_message_id, plaintext";
      listPendingMetadataForPeerDevice
      listPendingMetadataForConversation
      listPendingGroupMetadata
      async trimConversation() { return 0; }
    `;
    expect(checkOutboxMetadataDiscipline(bad)).toContain("OUTBOX_META_COLUMNS must not include plaintext");
  });
});
