/**
 * UI tests (decision 2026-12-06 (3)): a hardware-key failure is a hard error and the user gets a
 * clear warning. Each test builds its own HardwareKeys facade over a simulated native backend.
 */
import React from "react";
import { act, render, screen, userEvent } from "@testing-library/react-native";

import { HardwareKeyWarning, hardwareFailureMessage } from "@/components/identity/hardware-key-warning";
import { DSK_ALIAS, HardwareKeys, IDENTITY_WRAP_ALIAS } from "@/lib/identity/hardware-keys";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";

function phone(level: "SE" | "STRONGBOX" | "TEE" = "STRONGBOX") {
  const native = new MemoryNativeKeyBackend(level);
  const software = new SoftwareKeyBackend(new MemorySecretStorage());
  return { native, software, hk: new HardwareKeys({ native, software }) };
}

describe("HardwareKeyWarning", () => {
  it("shows nothing while the hardware works", async () => {
    const { hk } = phone();
    await render(<HardwareKeyWarning source={hk} />);
    await act(async () => {
      await hk.createSigningKey(DSK_ALIAS);
    });
    expect(screen.queryByTestId("hardware-key-warning")).toBeNull();
  });

  it("warns clearly when native key creation fails, and no software key is made", async () => {
    const { hk, native, software } = phone();
    native.failAlways("generateWrapKey");
    await render(<HardwareKeyWarning source={hk} />);
    await act(async () => {
      await expect(hk.wrap(IDENTITY_WRAP_ALIAS, new Uint8Array(32), new Uint8Array(1))).rejects.toMatchObject({
        code: "HARDWARE_FAILED",
      });
    });
    expect(screen.getByTestId("hardware-key-warning")).toBeTruthy();
    expect(screen.getByText("Secure hardware failed")).toBeTruthy();
    expect(screen.getByText(/will NOT fall back to weaker software keys/)).toBeTruthy();
    expect(await software.hasKey(IDENTITY_WRAP_ALIAS)).toBe(false);
  });

  it("shows a failure that happened before it mounted, can be dismissed, and reappears on a new failure", async () => {
    const { hk, native } = phone("SE");
    native.failNext("generateSigningKey");
    await expect(hk.createSigningKey(DSK_ALIAS)).rejects.toMatchObject({ code: "HARDWARE_FAILED" });
    await render(<HardwareKeyWarning source={hk} />);
    expect(screen.getByTestId("hardware-key-warning")).toBeTruthy();

    await userEvent.setup().press(screen.getByTestId("hardware-key-warning-dismiss"));
    expect(screen.queryByTestId("hardware-key-warning")).toBeNull();

    await act(async () => {
      await hk.createSigningKey(DSK_ALIAS); // recovered
      await new Promise((r) => setTimeout(r, 2));
      native.failNext("sign");
      await expect(hk.sign(DSK_ALIAS, new Uint8Array(8))).rejects.toMatchObject({ code: "HARDWARE_FAILED" });
    });
    expect(screen.getByTestId("hardware-key-warning")).toBeTruthy();
    expect(screen.getByText(/could not sign with your device key/)).toBeTruthy();
  });

  it("stops listening after unmount", async () => {
    const { hk, native } = phone();
    const view = await render(<HardwareKeyWarning source={hk} />);
    await view.unmount();
    native.failNext("generateSigningKey");
    await expect(hk.createSigningKey(DSK_ALIAS)).rejects.toMatchObject({ code: "HARDWARE_FAILED" });
    // No state update on an unmounted component (would log an act/unmounted warning) and no throw.
    expect(hk.recentFailures()).toHaveLength(1);
  });

  it("has a distinct message for software-only devices whose secure storage fails", () => {
    const m = hardwareFailureMessage({
      code: "BACKEND_FAILED",
      operation: "generate",
      alias: DSK_ALIAS,
      backend: "software",
      message: "x",
      at: 1,
    });
    expect(m.title).toBe("Secure key storage problem");
  });
});

describe("HardwareKeyWarning — round 3 warnings", () => {
  it("(6) a hardware key reset by a screen-lock change gets its own, clear warning", async () => {
    const { hk, native } = phone("SE");
    await hk.createSigningKey(DSK_ALIAS);
    await render(<HardwareKeyWarning source={hk} />);
    native.invalidate(DSK_ALIAS);
    await act(async () => {
      await expect(hk.sign(DSK_ALIAS, new Uint8Array(8))).rejects.toMatchObject({ code: "KEY_INVALIDATED" });
    });
    expect(screen.getByTestId("hardware-key-warning-key-invalidated")).toBeTruthy();
    expect(screen.getByText("Screen lock changed — set this phone up again")).toBeTruthy();
    expect(screen.getByText(/screen lock .* was changed or removed/)).toBeTruthy();
    expect(screen.queryByText("Secure hardware failed")).toBeNull();
  });

  it("(6) an invalidated wrap key (cannot unlock the identity key) shows the same screen-lock warning", async () => {
    const { hk, native } = phone("STRONGBOX");
    const aad = new Uint8Array([1]);
    const blob = await hk.wrap(IDENTITY_WRAP_ALIAS, new Uint8Array(32), aad);
    await render(<HardwareKeyWarning source={hk} />);
    native.invalidate(IDENTITY_WRAP_ALIAS);
    await act(async () => {
      await expect(hk.unwrap(IDENTITY_WRAP_ALIAS, blob, aad)).rejects.toMatchObject({ code: "KEY_INVALIDATED" });
    });
    expect(screen.getByTestId("hardware-key-warning-key-invalidated")).toBeTruthy();
  });

  it("(3) software-stored keys on a phone with hardware: 'set this phone up again'", async () => {
    const storage = new MemorySecretStorage();
    await new HardwareKeys({ native: null, software: new SoftwareKeyBackend(storage) }).createSigningKey(DSK_ALIAS);
    const hk = new HardwareKeys({ native: new MemoryNativeKeyBackend("TEE"), software: new SoftwareKeyBackend(storage) });
    await render(<HardwareKeyWarning source={hk} />);
    await act(async () => {
      expect(await hk.auditSoftwareFallback()).toEqual([DSK_ALIAS]);
    });
    expect(screen.getByTestId("hardware-key-warning-software-fallback")).toBeTruthy();
    expect(screen.getByText("This phone must be set up again")).toBeTruthy();
  });

  it("the four warnings are distinct", () => {
    const base = { operation: "sign" as const, alias: DSK_ALIAS, message: "x", at: 1 };
    const kinds = [
      hardwareFailureMessage({ ...base, code: "KEY_INVALIDATED", backend: "native" }),
      hardwareFailureMessage({ ...base, code: "SOFTWARE_FALLBACK", backend: "software", operation: "audit" }),
      hardwareFailureMessage({ ...base, code: "HARDWARE_FAILED", backend: "native" }),
      hardwareFailureMessage({ ...base, code: "BACKEND_FAILED", backend: "software" }),
    ];
    expect(new Set(kinds.map((k) => k.kind)).size).toBe(4);
    expect(new Set(kinds.map((k) => k.title)).size).toBe(4);
  });
});
