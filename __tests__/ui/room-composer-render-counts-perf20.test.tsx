/**
 * PERF-20 render-count isolation tests for the extracted RoomComposer sub-components.
 * Proves that typing N characters and focusing/blurring the input do not re-render
 * ComposerAttachmentControls, HoldRecordControls, or ComposerSendButton in either
 * direct (1:1) or group mode.
 */
import React from "react";
import { act, fireEvent, screen } from "@testing-library/react-native";
import { RoomComposer } from "@/components/chat/room-composer";
import { useComposerDraft } from "@/hooks/use-composer-draft";
import { useInputStore } from "@/stores/input-store";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

const renderCounts = {
  attachmentControls: 0,
  inputShell: 0,
  actionArea: 0,
  holdRecordControls: 0,
  sendButton: 0,
};

jest.mock("@/components/chat/composer/composer-attachment-controls", () => {
  const actual = jest.requireActual("@/components/chat/composer/composer-attachment-controls");
  const ReactActual = jest.requireActual("react") as typeof import("react");
  const Wrapped = ReactActual.memo(function CountingAttachmentControls(
    props: React.ComponentProps<typeof actual.ComposerAttachmentControls>,
  ) {
    renderCounts.attachmentControls += 1;
    return ReactActual.createElement(actual.ComposerAttachmentControls, props);
  });
  return { ...actual, ComposerAttachmentControls: Wrapped };
});

jest.mock("@/components/chat/composer/composer-input-shell", () => {
  const actual = jest.requireActual("@/components/chat/composer/composer-input-shell");
  const ReactActual = jest.requireActual("react") as typeof import("react");
  const Wrapped = ReactActual.memo(function CountingInputShell(
    props: React.ComponentProps<typeof actual.ComposerInputShell>,
  ) {
    renderCounts.inputShell += 1;
    return ReactActual.createElement(actual.ComposerInputShell, props);
  });
  return { ...actual, ComposerInputShell: Wrapped };
});

jest.mock("@/components/chat/composer/composer-action-area", () => {
  const actual = jest.requireActual("@/components/chat/composer/composer-action-area");
  const ReactActual = jest.requireActual("react") as typeof import("react");
  const Wrapped = ReactActual.memo(function CountingActionArea(
    props: React.ComponentProps<typeof actual.ComposerActionArea>,
  ) {
    renderCounts.actionArea += 1;
    return ReactActual.createElement(actual.ComposerActionArea, props);
  });
  return { ...actual, ComposerActionArea: Wrapped };
});

jest.mock("@/components/hold-record-controls", () => {
  const actual = jest.requireActual("@/components/hold-record-controls");
  const ReactActual = jest.requireActual("react") as typeof import("react");
  const Wrapped = ReactActual.forwardRef(function CountingHoldRecordControls(
    props: React.ComponentProps<typeof actual.HoldRecordControls>,
    ref: React.ForwardedRef<unknown>,
  ) {
    renderCounts.holdRecordControls += 1;
    return ReactActual.createElement(actual.HoldRecordControls, { ...props, ref });
  });
  return { ...actual, HoldRecordControls: Wrapped };
});

jest.mock("@/components/composer/composer-send-button", () => {
  const actual = jest.requireActual("@/components/composer/composer-send-button");
  const ReactActual = jest.requireActual("react") as typeof import("react");
  const Wrapped = ReactActual.memo(function CountingSendButton(
    props: React.ComponentProps<typeof actual.ComposerSendButton>,
  ) {
    renderCounts.sendButton += 1;
    return ReactActual.createElement(actual.ComposerSendButton, props);
  });
  return { ...actual, ComposerSendButton: Wrapped };
});

jest.mock("@/hooks/use-voice-recorder", () => ({
  useVoiceRecorder: () => ({
    isRecording: false,
    isLocked: false,
    elapsedMs: 0,
    lock: jest.fn(),
    start: jest.fn(async () => true),
    finish: jest.fn(async () => null),
    discard: jest.fn(async () => undefined),
    audioRecorder: {},
  }),
}));

function Harness({
  mode,
  conversationId,
}: {
  mode: "direct" | "group";
  conversationId: string;
}) {
  const { draft, getDraft, setDraft, clearDraft } = useComposerDraft(conversationId);
  const onReload = React.useCallback(async () => undefined, []);
  return (
    <RoomComposer
      mode={mode}
      conversationId={conversationId}
      draft={draft}
      getDraft={getDraft}
      setDraft={setDraft}
      clearDraft={clearDraft}
      sendBlockMessage={null}
      composerBlocked={null}
      onReloadMessages={onReload}
      testIDs={{
        input: "perf20-input",
        attach: "perf20-attach",
        attachPrefix: "perf20-attach",
        recordHint: "perf20-hint",
        sendButton: "perf20-send",
      }}
    />
  );
}

describe("PERF-20 RoomComposer sub-component render isolation", () => {
  beforeEach(() => {
    renderCounts.attachmentControls = 0;
    renderCounts.inputShell = 0;
    renderCounts.actionArea = 0;
    renderCounts.holdRecordControls = 0;
    renderCounts.sendButton = 0;
    useInputStore.setState({ recordMode: "video", recordHintSeen: true });
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it.each([
    { mode: "direct" as const },
    { mode: "group" as const },
  ])("typing 10 characters and focus/blur in $mode mode isolates sibling sub-components", async ({ mode }) => {
    const cid = randomId(mode);
    const services = mockAppServices({
      draftStore: {
        get: jest.fn(async () => ""),
        set: jest.fn(async () => undefined),
        clear: jest.fn(async () => undefined),
      } as never,
    });

    await renderWithServices(<Harness mode={mode} conversationId={cid} />, services);
    const input = screen.getByTestId("perf20-input");

    // Capture baseline right after initial mount + PanResponder effect settles.
    const baseAttach = renderCounts.attachmentControls;
    const baseInputShell = renderCounts.inputShell;
    const baseActionArea = renderCounts.actionArea;
    const baseHold = renderCounts.holdRecordControls;

    // Focus/blur must stay inside ComposerInputShell alone (never re-render attach/action/hold).
    await act(async () => {
      fireEvent(input, "focus");
      fireEvent(input, "blur");
    });
    expect(renderCounts.attachmentControls).toBe(baseAttach);
    expect(renderCounts.actionArea).toBe(baseActionArea);
    expect(renderCounts.holdRecordControls).toBe(baseHold);
    const inputShellAfterFocus = renderCounts.inputShell;

    // First character switches record -> send button (sendButton mounts once).
    await act(async () => {
      fireEvent.changeText(input, "a");
    });
    expect(screen.getByTestId("perf20-send")).toBeTruthy();
    const baseSendAfterFirstChar = renderCounts.sendButton;
    expect(baseSendAfterFirstChar).toBe(1);
    expect(renderCounts.attachmentControls).toBe(baseAttach);
    expect(renderCounts.inputShell).toBe(inputShellAfterFocus);
    expect(renderCounts.actionArea).toBe(baseActionArea);

    // Subsequent 9 characters must re-render zero sibling sub-components.
    for (let i = 2; i <= 10; i++) {
      await act(async () => {
        fireEvent.changeText(input, "a".repeat(i));
      });
    }

    expect(renderCounts.attachmentControls).toBe(baseAttach);
    expect(renderCounts.inputShell).toBe(inputShellAfterFocus);
    expect(renderCounts.actionArea).toBe(baseActionArea);
    expect(renderCounts.holdRecordControls).toBe(baseHold);
    expect(renderCounts.sendButton).toBe(baseSendAfterFirstChar);
    expect(inputShellAfterFocus).toBeGreaterThanOrEqual(baseInputShell);
  });
});
