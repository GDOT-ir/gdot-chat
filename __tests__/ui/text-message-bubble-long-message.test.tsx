import React from "react";
import { render, screen } from "@testing-library/react-native";

import { TextMessageBubble } from "@/components/reactions/text-message-bubble";
import { randomId } from "./helpers";

async function renderText(text: string) {
  const messageId = randomId("msg");
  await render(
    <TextMessageBubble
      messageId={messageId}
      text={text}
      time="12:00"
      isMine={false}
      primaryColor="#fff"
      timeColor="#ccc"
      deliveryStatus="delivered"
      bubbleStyle={[{}]}
      reactions={[]}
      myId={randomId("user")}
      onLongPress={jest.fn()}
      onReactionPress={jest.fn()}
    />,
  );
  return messageId;
}

function flatten(children: unknown): string {
  if (typeof children === "string") return children;
  if (Array.isArray(children)) return children.map(flatten).join("");
  if (children && typeof children === "object" && "props" in (children as any)) {
    return flatten((children as any).props.children);
  }
  return "";
}

describe("TextMessageBubble long messages", () => {
  it("renders a ~1,100-character padded message in full, without truncation", async () => {
    const longText = "padded-" + randomId("pad").replace(/[^a-z0-9]/gi, "") + "-" + "x".repeat(1100);
    expect(longText.length).toBeGreaterThan(1100);
    await renderText(longText);

    const node = screen.getByText(longText);
    expect(flatten(node.props.children)).toBe(longText);
    expect(node.props.numberOfLines).toBeUndefined();
    expect(node.props.ellipsizeMode).toBeUndefined();
  });
});
