import React from "react";
import { render, screen, within } from "@testing-library/react-native";

import { TextMessageBubble } from "@/components/reactions/text-message-bubble";
import { randomId } from "./helpers";

async function renderBubble(status: string | undefined, isMine = true) {
  const messageId = randomId("msg");
  const text = `hello-${randomId("txt")}`;
  await render(
    <TextMessageBubble
      messageId={messageId}
      text={text}
      time="12:00"
      isMine={isMine}
      primaryColor="#fff"
      timeColor="#ccc"
      deliveryStatus={status}
      bubbleStyle={[{}]}
      reactions={[]}
      myId={randomId("user")}
      onLongPress={jest.fn()}
      onReactionPress={jest.fn()}
    />,
  );
  return text;
}

function expectMeta(glyph: string) {
  expect(screen.getByText("12:00")).toBeTruthy();
  const meta = screen.getByText("12:00").parent;
  if (!meta) throw new Error("Missing message metadata row");
  expect(within(meta).getByText(glyph)).toBeTruthy();
}

describe("TextMessageBubble delivery ticks", () => {
  it("shows clock indicator while sending/pending/uploading", async () => {
    for (const status of ["sending", "pending", "uploading"] as const) {
      const text = await renderBubble(status);
      expect(screen.getByText(text)).toBeTruthy();
      expectMeta("◷");
      await screen.unmount();
    }
  });

  it("shows single tick when sent", async () => {
    const text = await renderBubble("sent");
    expect(screen.getByText(text)).toBeTruthy();
    expectMeta("✓");
  });

  it("shows double tick when delivered or read", async () => {
    const deliveredText = await renderBubble("delivered");
    expect(screen.getByText(deliveredText)).toBeTruthy();
    expectMeta("✓✓");
    await screen.unmount();

    const readText = await renderBubble("read");
    expect(screen.getByText(readText)).toBeTruthy();
    expect(screen.getByTestId("delivery-tick-read")).toBeTruthy();
  });

  it("shows failure mark when failed", async () => {
    const text = await renderBubble("failed");
    expect(screen.getByText(text)).toBeTruthy();
    expect(screen.getByTestId("delivery-tick-failed")).toBeTruthy();
  });

  it("hides ticks for inbound messages", async () => {
    const text = await renderBubble("delivered", false);
    expect(screen.getByText(text)).toBeTruthy();
    expect(screen.getByText("12:00")).toBeTruthy();
    expect(screen.queryByText(/✓/)).toBeNull();
  });
});
