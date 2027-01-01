import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  canConnectLocalPostgres,
  isCi,
  missingInputMessage,
  requireGeneratedPathOrSkipLocally,
  requireInputOrSkipLocally,
  requireLocalPostgresOrSkipLocally,
} from "./ci-env-guard";

describe("ci-env-guard", () => {
  it("treats CI=true/1 as CI and unset/empty/0/false as local", () => {
    expect(isCi({ CI: "true" })).toBe(true);
    expect(isCi({ CI: "1" })).toBe(true);
    expect(isCi({})).toBe(false);
    expect(isCi({ CI: "" })).toBe(false);
    expect(isCi({ CI: "0" })).toBe(false);
    expect(isCi({ CI: "false" })).toBe(false);
  });

  it("returns true whenever the input is available, on CI or locally", () => {
    expect(requireInputOrSkipLocally(true, "android/", { env: { CI: "true" } })).toBe(true);
    expect(requireInputOrSkipLocally(true, "android/", { env: {} })).toBe(true);
  });

  it("returns false (skip) locally when the input is missing", () => {
    expect(requireInputOrSkipLocally(false, "android/", { env: {} })).toBe(false);
    expect(requireInputOrSkipLocally(false, "android/", { env: { CI: "false" } })).toBe(false);
  });

  it("throws a clear error on CI when the input is missing", () => {
    expect(() => requireInputOrSkipLocally(false, "android/gradlew", { env: { CI: "true" } })).toThrow(
      /Required test input is missing on CI: android\/gradlew\./,
    );
    expect(missingInputMessage("x", "detail")).toContain("detail");
    expect(missingInputMessage("x")).toContain("failure, not a skip");
  });

  it("checks generated paths on disk", () => {
    const present = path.resolve(__dirname, "ci-env-guard.ts");
    const absent = path.resolve(__dirname, "does-not-exist-gc282", "build.gradle");
    expect(requireGeneratedPathOrSkipLocally(present, "helper", { CI: "true" })).toBe(true);
    expect(requireGeneratedPathOrSkipLocally(absent, "generated file", {})).toBe(false);
    expect(() => requireGeneratedPathOrSkipLocally(absent, "generated file", { CI: "1" })).toThrow(
      /generated file.*expo prebuild/s,
    );
  });

  it("applies the same rule to a local Postgres", () => {
    expect(requireLocalPostgresOrSkipLocally(true, "127.0.0.1:5432", { CI: "true" })).toBe(true);
    expect(requireLocalPostgresOrSkipLocally(false, "127.0.0.1:5432", {})).toBe(false);
    expect(() => requireLocalPostgresOrSkipLocally(false, "127.0.0.1:5432", { CI: "true" })).toThrow(
      /local Postgres on 127\.0\.0\.1:5432/,
    );
  });

  it("reports an unreachable Postgres port as not connectable", () => {
    // Port 1 on loopback refuses connections; nothing is started or stopped here.
    expect(canConnectLocalPostgres("127.0.0.1", 1)).toBe(false);
  });
});
