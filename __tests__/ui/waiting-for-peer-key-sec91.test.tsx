import React from "react";
import { screen } from "@testing-library/react-native";

import { BubbleMetaRow } from "@/components/reactions/bubble-meta-row";
import { deliveryIndicatorForStatus } from "@/components/reactions/delivery-status";
import { bubbleMetaColorsFor } from "@/lib/ui/bubble-meta-colors";
import { useColors } from "@/stores/theme-store";
import { renderWithServices } from "./helpers";

function Harness({ status }: { status: string }) {
  const colors = useColors();
  const meta = bubbleMetaColorsFor(colors);
  return (
    <BubbleMetaRow
      messageId="m-peer-wait-1"
      time="12:34"
      isMine
      timeColor={meta.sent}
      deliveryStatus={status}
    />
  );
}

describe("SEC-91 waiting_for_peer_key UI state", () => {
  it("maps waiting_for_peer_key to non-blocking Waiting for secure delivery indicator", () => {
    expect(deliveryIndicatorForStatus(true, "waiting_for_peer_key")).toEqual({
      text: " ◷ Waiting for secure delivery",
      tone: "waiting",
      label: "Waiting for secure delivery",
    });
    expect(deliveryIndicatorForStatus(false, "waiting_for_peer_key").tone).toBe("none");
  });

  it("renders waiting indicator in BubbleMetaRow using theme colors only", async () => {
    await renderWithServices(<Harness status="waiting_for_peer_key" />);
    expect(screen.getByTestId("delivery-tick-waiting")).toBeTruthy();
    expect(screen.getByLabelText("Waiting for secure delivery")).toBeTruthy();
  });
});
