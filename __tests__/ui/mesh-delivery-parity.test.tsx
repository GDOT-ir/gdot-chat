import React from "react";
import { render } from "@testing-library/react-native";
import { Text } from "react-native";

import { ChatMessageRow } from "@/components/chat/chat-message-row";
import { MeshOfflineBanner } from "@/components/mesh/mesh-offline-banner";
import { deliveryTransportBadgeLabel } from "@/components/reactions/delivery-status";
import { DEFAULT_MESH_SETTINGS } from "@/lib/mesh/mesh-types";
import type { Message } from "@/lib/chat/types";

let mockMeshSnap = {
  settings: { ...DEFAULT_MESH_SETTINGS, enabled: false },
  active: false,
  serverReachable: true,
  manualOverrideActive: false,
  peers: [] as { peerId: string; transports: string[]; lastSeenAt: number }[],
  transportStatus: { running: false, activeTransports: [], peerCount: 0 },
};

jest.mock("@/lib/services/app-services-context", () => ({
  useAppServices: () => ({
    meshRelayService: {
      getSnapshot: () => mockMeshSnap,
      subscribe: () => () => {},
    },
  }),
}));

jest.mock("@/hooks/use-color-scheme", () => ({
  useColorScheme: () => "light",
}));

function makeMsg(overrides: Partial<Message>): Message {
  return {
    id: "m-1",
    chatId: "c-1",
    sender: "me",
    isMine: true,
    time: "12:00",
    kind: "text",
    text: "Hello mesh",
    deliveryStatus: "delivered",
    ...overrides,
  };
}

describe("Mesh delivery badge & offline banner parity (1:1 and groups)", () => {
  it("maps deliveryTransport to 'Mesh' badge label only for mesh", () => {
    expect(deliveryTransportBadgeLabel("mesh")).toBe("Nearby");
    expect(deliveryTransportBadgeLabel("server")).toBe("");
    expect(deliveryTransportBadgeLabel(undefined)).toBe("");
  });

  it("shows 'Mesh' badge in both 1:1 and group ChatMessageRow and hides it for server messages", async () => {
    const noop = jest.fn();

    // 1:1 message delivered over mesh
    const direct = await render(
      <ChatMessageRow
        item={makeMsg({ id: "direct-mesh", deliveryTransport: "mesh" })}
        currentUserId="me"
        isActive={false}
        onLongPress={noop}
        onReactionPress={noop}
        onActivatePlayback={noop}
        onDeactivatePlayback={noop}
        onDownloadMedia={noop}
      />,
    );
    expect(direct.getByTestId("mesh-delivery-badge-direct-mesh").props.children).toBe("Nearby");

    // Group message delivered over mesh (with sender header & group footer)
    const group = await render(
      <ChatMessageRow
        item={makeMsg({
          id: "group-mesh",
          sender: "Alice",
          isMine: false,
          deliveryTransport: "mesh",
        })}
        currentUserId="me"
        isActive={false}
        header={<Text>Alice</Text>}
        footer={<Text>Delivered to 2</Text>}
        onLongPress={noop}
        onReactionPress={noop}
        onActivatePlayback={noop}
        onDeactivatePlayback={noop}
        onDownloadMedia={noop}
      />,
    );
    expect(group.getByTestId("mesh-delivery-badge-group-mesh").props.children).toBe("Nearby");

    // Server message has no Mesh badge
    const server = await render(
      <ChatMessageRow
        item={makeMsg({ id: "direct-server", deliveryTransport: "server" })}
        currentUserId="me"
        isActive={false}
        onLongPress={noop}
        onReactionPress={noop}
        onActivatePlayback={noop}
        onDeactivatePlayback={noop}
        onDownloadMedia={noop}
      />,
    );
    expect(server.queryByTestId("mesh-delivery-badge-direct-server")).toBeNull();
  });

  it("shows MeshOfflineBanner only when Mesh is enabled and active", async () => {
    mockMeshSnap = {
      ...mockMeshSnap,
      settings: { ...DEFAULT_MESH_SETTINGS, enabled: false },
      active: false,
    };
    const hidden = await render(<MeshOfflineBanner />);
    expect(hidden.queryByTestId("mesh-offline-banner")).toBeNull();

    mockMeshSnap = {
      ...mockMeshSnap,
      settings: { ...DEFAULT_MESH_SETTINGS, enabled: true },
      active: true,
      peers: [{ peerId: "p1", transports: ["lan"], lastSeenAt: Date.now() }],
    };
    const shown = await render(<MeshOfflineBanner />);
    expect(shown.getByTestId("mesh-offline-banner")).toBeTruthy();
  });
});

