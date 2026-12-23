import React from "react";
import { TextInput } from "react-native";
import { screen, userEvent } from "@testing-library/react-native";

import { SecurePinKeypad } from "@/components/lock/secure-pin-keypad";
import { renderWithServices } from "./helpers";

describe("SecurePinKeypad (SEC-09 Phase 2)", () => {
  it("renders no TextInput, tracks digits in a Uint8Array, and zeroes internal buffer on submit", async () => {
    const bufRef: React.MutableRefObject<Uint8Array | null> = { current: null };
    let captured: number[] = [];
    const onSubmit = jest.fn((bytes: Uint8Array) => {
      captured = Array.from(bytes);
    });
    const user = userEvent.setup();
    const view = await renderWithServices(
      <SecurePinKeypad minLength={8} onSubmit={onSubmit} bufferRef={bufRef} />,
    );

    // Zero TextInput rendered so OS keyboard / IME never receives PIN digits.
    expect(view.container.queryAll((i) => i.type === "TextInput")).toHaveLength(0);

    const digits = [1, 2, 3, 4, 5, 6, 7, 8];
    for (const d of digits) {
      await user.press(screen.getByTestId(`pin-key-${d}`));
    }

    expect(screen.getByTestId("pin-dots").props.accessibilityLabel).toBe("8 digits entered");
    expect(bufRef.current).not.toBeNull();
    expect(Array.from(bufRef.current!.slice(0, 8))).toEqual(digits.map((d) => 0x30 + d));

    await user.press(screen.getByTestId("pin-unlock-button"));

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(captured).toEqual(digits.map((d) => 0x30 + d));
    // Internal buffer is wiped immediately on submit.
    expect(Array.from(bufRef.current!).every((b) => b === 0)).toBe(true);
    expect(screen.getByTestId("pin-dots").props.accessibilityLabel).toBe("0 digits entered");
  });

  it("supports backspace, clear, and too-short guard", async () => {
    const bufRef: React.MutableRefObject<Uint8Array | null> = { current: null };
    const onSubmit = jest.fn();
    const onTooShort = jest.fn();
    const user = userEvent.setup();
    await renderWithServices(
      <SecurePinKeypad minLength={8} onSubmit={onSubmit} onTooShort={onTooShort} bufferRef={bufRef} />,
    );

    await user.press(screen.getByTestId("pin-key-9"));
    await user.press(screen.getByTestId("pin-key-0"));
    expect(screen.getByTestId("pin-dots").props.accessibilityLabel).toBe("2 digits entered");

    await user.press(screen.getByTestId("pin-key-backspace"));
    expect(screen.getByTestId("pin-dots").props.accessibilityLabel).toBe("1 digits entered");
    expect(bufRef.current![1]).toBe(0);

    await user.press(screen.getByTestId("pin-unlock-button"));
    expect(onTooShort).toHaveBeenCalledWith(8);
    expect(onSubmit).not.toHaveBeenCalled();

    await user.press(screen.getByTestId("pin-key-clear"));
    expect(screen.getByTestId("pin-dots").props.accessibilityLabel).toBe("0 digits entered");
    expect(Array.from(bufRef.current!).every((b) => b === 0)).toBe(true);
  });

  it("zeroes internal buffer on unmount", async () => {
    const bufRef: React.MutableRefObject<Uint8Array | null> = { current: null };
    const user = userEvent.setup();
    const view = await renderWithServices(
      <SecurePinKeypad minLength={8} onSubmit={jest.fn()} bufferRef={bufRef} />,
    );

    await user.press(screen.getByTestId("pin-key-4"));
    await user.press(screen.getByTestId("pin-key-2"));
    expect(bufRef.current![0]).toBe(0x34);
    expect(bufRef.current![1]).toBe(0x32);

    await view.unmount();
    expect(Array.from(bufRef.current!).every((b) => b === 0)).toBe(true);
  });

  it("renders optional biometric shortcut button when configured", async () => {
    const onBio = jest.fn();
    const user = userEvent.setup();
    await renderWithServices(
      <SecurePinKeypad
        minLength={8}
        onSubmit={jest.fn()}
        biometricLabel="Face ID"
        onBiometricPress={onBio}
      />,
    );

    await user.press(screen.getByTestId("biometric-unlock-button"));
    expect(onBio).toHaveBeenCalledTimes(1);
  });
});
