import { afterEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";

import { friendlyErrorMessage, isSecurityWarningMessage, logUiError } from "@/lib/ui/friendly-error";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("friendlyErrorMessage", () => {
  it("is silent in release builds (__DEV__ === false)", () => {
    vi.stubGlobal("__DEV__", false);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const shown = friendlyErrorMessage(new Error("nonce must be 32 bytes"), "Something went wrong. Try again.", "unit");
    expect(shown).toBe("Something went wrong. Try again.");
    expect(warn).not.toHaveBeenCalled();
  });

  it("uses the fallback for internal errors and logs the raw detail without secrets in dev builds", () => {
    vi.stubGlobal("__DEV__", true);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const token = "Bearer " + randomBytes(24).toString("hex");
    const shown = friendlyErrorMessage(new Error("nonce must be 32 bytes " + token), "Something went wrong. Try again.", "unit");
    expect(shown).toBe("Something went wrong. Try again.");
    const logged = warn.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(logged).toContain("[ui-error] unit");
    expect(logged).toContain("nonce must be 32 bytes");
    expect(logged).not.toContain(token);
  });

  it("uses the fallback for empty, lowercase developer, and identifier-like messages", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(friendlyErrorMessage(new Error(""), "Fallback.")).toBe("Fallback.");
    expect(friendlyErrorMessage(new Error("send failed because of bad state"), "Fallback.")).toBe("Fallback.");
    expect(friendlyErrorMessage(new Error("Invalid payload length"), "Fallback.")).toBe("Fallback.");
    expect(friendlyErrorMessage("plain string failure", "Fallback.")).toBe("Fallback.");
    expect(friendlyErrorMessage(null, "Fallback.")).toBe("Fallback.");
  });

  it("keeps messages the app already wrote for people", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(friendlyErrorMessage(new Error("Wrong PIN."), "Fallback.")).toBe("Wrong PIN.");
    expect(friendlyErrorMessage(new Error("This recovery code does not belong to this account."), "Fallback.")).toBe(
      "This recovery code does not belong to this account.",
    );
  });

  it("rewrites known jargon into plain words", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(friendlyErrorMessage(new Error("The passphrase is not correct."), "x")).toBe("The password is not correct.");
    expect(friendlyErrorMessage(new Error("Session expired. Please sign in again."), "x")).toBe(
      "Your sign-in has expired. Please sign in again.",
    );
    expect(friendlyErrorMessage(new Error("Corrupt PIN-wrapped KEK"), "x")).toBe(
      "The saved lock data on this phone is damaged. Sign out and set this phone up again.",
    );
    expect(friendlyErrorMessage(new Error("Federated attachment download failed (HTTP 502)"), "x")).toBe(
      "Could not download this file from the other server.",
    );
  });

  it("leaves security warning text exactly as it is", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const warning = "Security warning: the master identity key fingerprint does not match the verified device list.";
    expect(isSecurityWarningMessage(warning)).toBe(true);
    expect(friendlyErrorMessage(new Error(warning), "Fallback.")).toBe(warning);
    const changed = "This contact's identity changed.";
    expect(friendlyErrorMessage(new Error(changed), "Fallback.")).toBe(changed);
  });

  it("never throws when logging fails", () => {
    vi.stubGlobal("__DEV__", true);
    vi.spyOn(console, "warn").mockImplementation(() => {
      throw new Error("log failed");
    });
    expect(() => logUiError("unit", new Error("x"))).not.toThrow();
    expect(friendlyErrorMessage(new Error("Wrong PIN."), "Fallback.")).toBe("Wrong PIN.");
  });
});
