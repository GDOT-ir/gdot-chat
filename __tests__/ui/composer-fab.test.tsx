import React, { useState } from "react";
import { TextInput, View } from "react-native";
import {
  fireEvent,
  render,
  screen,
  userEvent,
} from "@testing-library/react-native";

import { COMPOSER_FAB_DISABLED_OPACITY, ComposerFab } from "@/components/composer-fab";
import { randomId } from "./helpers";

function MiniComposer({ onSend }: { onSend: (text: string) => void }) {
  const [draft, setDraft] = useState("");
  const trimmed = draft.trim();
  return (
    <View>
      <TextInput
        placeholder="Type a message..."
        value={draft}
        onChangeText={setDraft}
      />
      <ComposerFab
        isSendOnly={trimmed.length > 0}
        composerMode="send"
        onSendText={() => onSend(trimmed)}
        onCycleSendEmpty={jest.fn()}
        fabColor="#3B82F6"
        iconColor="#fff"
      />
    </View>
  );
}

describe("ComposerFab send", () => {
  it("exposes send control only when draft is non-empty and fires onSendText", async () => {
    const body = `hi-${randomId("body")}`;
    const onSend = jest.fn();
    const user = userEvent.setup();
    render(<MiniComposer onSend={onSend} />);

    expect(screen.queryByLabelText("Send message")).toBeNull();
    expect(screen.getByLabelText("Switch to voice message")).toBeTruthy();

    await user.type(screen.getByPlaceholderText("Type a message..."), body);
    expect(screen.getByLabelText("Send message")).toBeTruthy();

    await user.press(screen.getByLabelText("Send message"));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith(body);
  });

  it("cycles empty composer modes via accessibility control", () => {
    const onCycle = jest.fn();
    render(
      <ComposerFab
        isSendOnly={false}
        composerMode="send"
        onSendText={jest.fn()}
        onCycleSendEmpty={onCycle}
        fabColor="#3B82F6"
        iconColor="#fff"
      />,
    );
    fireEvent.press(screen.getByLabelText("Switch to voice message"));
    expect(onCycle).toHaveBeenCalledTimes(1);
  });
});

describe("ComposerFab disabled (Phase 2 round 0)", () => {
  it("greys out, reports disabled, explains why and ignores taps in every mode", async () => {
    const reason = `blocked-${randomId("why")}`;
    for (const [isSendOnly, composerMode] of [
      [true, "send"],
      [false, "send"],
      [false, "voice"],
      [false, "video"],
    ] as const) {
      const onSend = jest.fn();
      const onCycle = jest.fn();
      const { unmount } = render(
        <ComposerFab
          isSendOnly={isSendOnly}
          composerMode={composerMode}
          onSendText={onSend}
          onCycleSendEmpty={onCycle}
          fabColor="#3B82F6"
          iconColor="#fff"
          disabled
          disabledReason={reason}
          testID="fab-under-test"
        />,
      );
      const btn = screen.getByTestId("fab-under-test");
      expect(btn.props.accessibilityState).toMatchObject({ disabled: true });
      expect(btn.props.accessibilityHint).toBe(reason);
      expect(JSON.stringify(btn.props.style)).toContain(String(COMPOSER_FAB_DISABLED_OPACITY));
      fireEvent.press(btn);
      expect(onSend).not.toHaveBeenCalled();
      expect(onCycle).not.toHaveBeenCalled();
      unmount();
    }
  });

  it("enabled send button reports enabled and fires", () => {
    const onSend = jest.fn();
    render(
      <ComposerFab isSendOnly composerMode="send" onSendText={onSend} onCycleSendEmpty={jest.fn()} fabColor="#000" iconColor="#fff" testID="fab-ok" />,
    );
    expect(screen.getByTestId("fab-ok").props.accessibilityState).toMatchObject({ disabled: false });
    fireEvent.press(screen.getByTestId("fab-ok"));
    expect(onSend).toHaveBeenCalledTimes(1);
  });
});
