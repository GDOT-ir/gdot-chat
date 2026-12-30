import { describe, expect, it } from "vitest";
import { formatStorageSize } from "@/lib/storage/app-storage-usage";

describe("storage size labels", () => {
  it("formats bytes without inventing a size", () => {
    expect(formatStorageSize(0)).toBe("0 B");
    expect(formatStorageSize(512)).toBe("512 B");
    expect(formatStorageSize(1536)).toBe("1.5 KB");
    expect(formatStorageSize(12.4 * 1024 * 1024 * 1024)).toBe("12 GB");
    expect(formatStorageSize(Number.NaN)).toBe("Not checked");
  });
});
