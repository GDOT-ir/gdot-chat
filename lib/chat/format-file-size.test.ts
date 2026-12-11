import { describe, expect, it } from "vitest";

import { formatFileSize } from "@/lib/chat/format-file-size";

describe("formatFileSize", () => {
  it.each([
    [0, "0 B"],
    [834, "834 B"],
    [1024, "1 KB"],
    [1536, "1.5 KB"],
    [12 * 1024, "12 KB"],
    [4.2 * 1024 * 1024, "4.2 MB"],
    [1.1 * 1024 ** 3, "1.1 GB"],
  ])("%d → %s", (n, s) => expect(formatFileSize(n)).toBe(s));

  it("unknown sizes show nothing", () => {
    expect(formatFileSize(undefined)).toBe("");
    expect(formatFileSize(-1)).toBe("");
    expect(formatFileSize(Number.NaN)).toBe("");
  });
});
