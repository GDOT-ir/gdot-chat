import { afterEach, describe, expect, it, vi } from "vitest";
import { devError, devLog, devWarn } from "./logger";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("dev logger", () => {
  it("is a strict no-op for log, warn, and error in release builds (__DEV__ === false)", () => {
    vi.stubGlobal("__DEV__", false);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);

    devLog("secret-id", crypto.randomUUID());
    devWarn("warn-detail", crypto.randomUUID());
    devError("err-detail", crypto.randomUUID());

    expect(log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(err).not.toHaveBeenCalled();
  });

  it("forwards log, warn, and error to console in dev builds (__DEV__ === true)", () => {
    vi.stubGlobal("__DEV__", true);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const id = crypto.randomUUID();
    devLog("hello", id);
    devWarn("careful", id);
    devError("boom", id);

    expect(log).toHaveBeenCalledWith("hello", id);
    expect(warn).toHaveBeenCalledWith("careful", id);
    expect(err).toHaveBeenCalledWith("boom", id);
  });
});
