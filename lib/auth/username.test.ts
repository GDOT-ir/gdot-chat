import { describe, expect, it } from "vitest";

import { registrationErrorMessage } from "./account-flows";
import { isValidUsername, normalizeUsername, USERNAME_RULE_MESSAGE } from "./username";

describe("username whitelist (mirrors server UsernameRules)", () => {
  it.each(["abc", "alice_2", "a" + "b".repeat(31), "z00"])("accepts %s", (n) => {
    expect(isValidUsername(n)).toBe(true);
  });
  it.each(["", "ab", "1abc", "_abc", "al ice", "alice-x", "a" + "b".repeat(32), "аlice", "ALICE", "ali.ce", "alicé"])(
    "rejects %j",
    (n) => expect(isValidUsername(n)).toBe(false),
  );
  it("normalizes by trim + lower-case before checking", () => {
    expect(normalizeUsername("  Alice_1 ")).toBe("alice_1");
    expect(isValidUsername(normalizeUsername("  Alice_1 "))).toBe(true);
    expect(normalizeUsername(undefined)).toBe("");
  });
  it("registration 400 text states the real rule", () => {
    expect(registrationErrorMessage({ status: 400 })).toContain(USERNAME_RULE_MESSAGE);
  });
});
