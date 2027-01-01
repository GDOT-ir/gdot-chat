import React from "react";
import { act, render } from "@testing-library/react-native";

import {
  useChatsListTopPin,
  type ChatsListTopPin,
} from "@/hooks/use-chats-list-top-pin";
import {
  isAtListTop,
  shouldRevealPrependedTopRow,
} from "@/lib/ui/chats-list-top-pin";

const scrollEvent = (y: number) =>
  ({ nativeEvent: { contentOffset: { x: 0, y } } }) as never;

function Harness({ id, onReady }: { id: string; onReady: (pin: ChatsListTopPin) => void }) {
  const pin = useChatsListTopPin(id);
  React.useEffect(() => {
    onReady(pin);
  });
  return null;
}

describe("chats list top pin", () => {
  it("decides when a prepended top row should be revealed", () => {
    expect(isAtListTop(0)).toBe(true);
    expect(isAtListTop(120)).toBe(false);
    expect(shouldRevealPrependedTopRow("request:a", "group-request:b", true)).toBe(true);
    expect(shouldRevealPrependedTopRow("request:a", "group-request:b", false)).toBe(false);
    expect(shouldRevealPrependedTopRow("request:a", "request:a", true)).toBe(false);
    expect(shouldRevealPrependedTopRow(undefined, "request:a", true)).toBe(false);
  });

  it("scrolls back to the top when a new first row arrives while pinned to the top", async () => {
    const scrollToOffset = jest.fn();
    let pin!: ChatsListTopPin;
    const onReady = (value: ChatsListTopPin) => {
      pin = value;
    };
    const view = await render(<Harness id="request:a" onReady={onReady} />);
    pin.attachList({ scrollToOffset });

    // FlashList shifts the offset itself; that is not a user scroll.
    await act(async () => pin.onScroll(scrollEvent(426)));
    await view.rerender(<Harness id="group-request:b" onReady={onReady} />);

    expect(scrollToOffset).toHaveBeenCalledWith({ offset: 0, animated: false });
  });

  it("does not move the list when the user has scrolled down", async () => {
    const scrollToOffset = jest.fn();
    let pin!: ChatsListTopPin;
    const onReady = (value: ChatsListTopPin) => {
      pin = value;
    };
    const view = await render(<Harness id="chat:a" onReady={onReady} />);
    pin.attachList({ scrollToOffset });

    await act(async () => {
      pin.onScrollBeginDrag();
      pin.onScroll(scrollEvent(900));
      pin.onMomentumScrollEnd(scrollEvent(900));
    });
    await view.rerender(<Harness id="group-request:b" onReady={onReady} />);

    expect(scrollToOffset).not.toHaveBeenCalled();
  });
});

describe("chats list top pin after FlashList shifts a prepended row", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it("scrolls back to the top again after the later shift", async () => {
    const scrollToOffset = jest.fn();
    let pin!: ChatsListTopPin;
    const onReady = (value: ChatsListTopPin) => {
      pin = value;
    };
    const view = await render(<Harness id="chat:a" onReady={onReady} />);
    pin.attachList({ scrollToOffset });
    await view.rerender(<Harness id="request:b" onReady={onReady} />);

    expect(scrollToOffset).toHaveBeenCalledTimes(1);
    await act(async () => {
      jest.advanceTimersByTime(400);
    });
    expect(scrollToOffset.mock.calls.length).toBeGreaterThanOrEqual(3);
    for (const call of scrollToOffset.mock.calls) {
      expect(call[0]).toEqual({ offset: 0, animated: false });
    }
  });

  it("does not pull the list back after the user starts scrolling", async () => {
    const scrollToOffset = jest.fn();
    let pin!: ChatsListTopPin;
    const onReady = (value: ChatsListTopPin) => {
      pin = value;
    };
    const view = await render(<Harness id="chat:a" onReady={onReady} />);
    pin.attachList({ scrollToOffset });
    await view.rerender(<Harness id="request:b" onReady={onReady} />);
    expect(scrollToOffset).toHaveBeenCalledTimes(1);

    await act(async () => {
      pin.onScrollBeginDrag();
      jest.advanceTimersByTime(400);
    });
    expect(scrollToOffset).toHaveBeenCalledTimes(1);
  });
});
