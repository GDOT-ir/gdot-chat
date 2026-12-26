import path from "node:path";
import { describe, expect, it } from "vitest";
import { scanGroupMetadataPlaintext } from "./group-metadata-plaintext-guard";

const REPO_ROOT = path.resolve(__dirname, "../..");

describe("SEC-71 group metadata plaintext ratchet guard", () => {
  it("forbids plaintext group metadata on client create, sync, and all server write paths", () => {
    expect(scanGroupMetadataPlaintext(REPO_ROOT)).toEqual([]);
  });
});
