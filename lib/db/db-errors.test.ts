import { describe, expect, it } from "vitest";

import {
  DbLockedError,
  isDbLockedError,
  isDeadNativeHandleError,
  isQuietDbCancel,
} from "@/lib/db/db-errors";

describe("DbLockedError helpers", () => {
  it("detects DbLockedError and code", () => {
    expect(isDbLockedError(new DbLockedError())).toBe(true);
    expect(isDbLockedError({ code: "DB_LOCKED" })).toBe(true);
    expect(isDbLockedError(new Error("DB not open"))).toBe(false);
  });

  it("treats lock/close races as quiet cancel", () => {
    expect(isQuietDbCancel(new DbLockedError())).toBe(true);
    expect(isQuietDbCancel(new Error("DB not open"))).toBe(true);
    expect(
      isQuietDbCancel(new Error("Access to closed resource")),
    ).toBe(true);
    expect(isQuietDbCancel(new Error("network"))).toBe(false);
  });
});

describe("isDeadNativeHandleError (GC-16)", () => {
  it.each([
    "Call to function 'NativeDatabase.prepareAsync' has been rejected.\n→ Caused by: java.lang.NullPointerException",
    "Call to function 'NativeStatement.runAsync' has been rejected.\n→ Caused by: java.lang.NullPointerException: Attempt to invoke virtual method",
    "java.lang.NullPointerException",
    "Call to function 'NativeDatabase.prepareAsync' has been rejected.\n→ Caused by: Access to closed resource",
  ])("dead: %s", (msg) => {
    expect(isDeadNativeHandleError(new Error(msg))).toBe(true);
  });

  it.each([
    "Call to function 'NativeStatement.runAsync' has been rejected.\n→ Caused by: Error code 19: UNIQUE constraint failed",
    "DB_LOCKED",
    "no such table: messages",
    "Access to closed resource",
  ])("not dead: %s", (msg) => {
    expect(isDeadNativeHandleError(new Error(msg))).toBe(false);
  });

  it("accepts non-Error values", () => {
    expect(isDeadNativeHandleError("java.lang.NullPointerException")).toBe(true);
    expect(isDeadNativeHandleError(undefined)).toBe(false);
  });
});
