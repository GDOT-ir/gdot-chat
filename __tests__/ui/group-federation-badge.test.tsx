import React from "react";
import { screen, waitFor } from "@testing-library/react-native";

import GroupInfoScreen from "@/app/GroupInfo";
import GroupRoomScreen from "@/app/GroupRoom";
import type { LocalGroup, LocalGroupMember } from "@/lib/db/group-store";
import { mockAppServices, randomId, renderWithServices, trustStatus } from "./helpers";

const expoRouter = jest.requireMock("expo-router") as {
  useLocalSearchParams: jest.Mock;
};

function makeGroup(id: string, homeServerDomain: string | null = null): LocalGroup {
  return {
    id,
    encryptedMetadata: null,
    createdByUserId: randomId("creator"),
    createdAt: Date.now(),
    myRole: "member",
    lastMessagePreview: "",
    lastMessageAt: Date.now(),
    unreadCount: 0,
    homeServerDomain,
  };
}

function makeLocalMember(
  groupId: string,
  username: string,
  serverDomain: string | null = null,
): LocalGroupMember {
  return {
    groupId,
    userId: randomId(username),
    username,
    role: "member",
    joinedAt: Date.now(),
    leftAt: null,
    serverDomain,
  };
}

function roomServices(opts: {
  group: LocalGroup;
  members: LocalGroupMember[];
  trustPins?: Record<string, { ktWitnessQuorum: number }>;
}) {
  return mockAppServices({
    messageStore: {
      listByConversation: jest.fn(async () => []),
    } as never,
    syncService: {
      sendGroupOutgoing: jest.fn(async () => undefined),
      sendGroupOutgoingMedia: jest.fn(async () => undefined),
      sendReaction: jest.fn(async () => undefined),
      getGroupReceiptAggregate: jest.fn(async () => null),
      markGroupMessagesRead: jest.fn(async () => undefined),
      setReactionAppliedHandler: jest.fn(),
    } as never,
    identityStore: {
      getLocalIdentity: jest.fn(async () => ({
        userId: randomId("me"),
        deviceId: randomId("dev"),
      })),
    } as never,
    groupStore: {
      getGroup: jest.fn(async () => opts.group),
      listMembers: jest.fn(async () => opts.members),
      touchPreview: jest.fn(async () => undefined),
    } as never,
    reactionStore: {
      listForConversation: jest.fn(async () => new Map()),
      userHasReaction: jest.fn(async () => false),
    } as never,
    federatedTrustStore: {
      get: jest.fn(async (domain: string) => opts.trustPins?.[domain] ?? null),
    } as never,
  });
}

describe("FEAT-34 federated badges in GroupRoom and GroupInfo", () => {
  it("hides the badge for a local-only group in GroupRoom", async () => {
    const groupId = randomId("g-local");
    expoRouter.useLocalSearchParams.mockReturnValue({ id: groupId, name: "Local Team" });
    await renderWithServices(
      <GroupRoomScreen />,
      roomServices({
        group: makeGroup(groupId, null),
        members: [makeLocalMember(groupId, "alice", null), makeLocalMember(groupId, "bob", null)],
      }),
    );

    await waitFor(() => {
      expect(screen.queryByTestId("group-federated-badge")).toBeNull();
    });
  });

  it("shows remote home server domain and M=0 warning in GroupRoom for a remote-home group", async () => {
    const groupId = randomId("g-remote");
    expoRouter.useLocalSearchParams.mockReturnValue({ id: groupId, name: "Remote Group" });
    await renderWithServices(
      <GroupRoomScreen />,
      roomServices({
        group: makeGroup(groupId, "Server-B.Example"),
        members: [makeLocalMember(groupId, "alice", "server-b.example")],
        trustPins: { "server-b.example": { ktWitnessQuorum: 0 } },
      }),
    );

    const badge = await screen.findByTestId("group-federated-badge");
    expect(badge.props.accessibilityLabel).toBe("Federated group hosted on server-b.example");
    expect(await screen.findByText("Home server: @server-b.example")).toBeTruthy();
    expect(await screen.findByTestId("federated-unwitnessed-warning")).toBeTruthy();
  });

  it("shows compact Federated indicator in GroupRoom for a local-home group with federated members", async () => {
    const groupId = randomId("g-mixed");
    expoRouter.useLocalSearchParams.mockReturnValue({ id: groupId, name: "Mixed Group" });
    await renderWithServices(
      <GroupRoomScreen />,
      roomServices({
        group: makeGroup(groupId, null),
        members: [
          makeLocalMember(groupId, "local-user", null),
          makeLocalMember(groupId, "remote-user", "partner.example"),
        ],
        trustPins: { "partner.example": { ktWitnessQuorum: 2 } },
      }),
    );

    const badge = await screen.findByTestId("group-federated-badge");
    expect(badge.props.accessibilityLabel).toBe("Federated group with members on partner.example");
    expect(await screen.findByText("Federated")).toBeTruthy();
    expect(screen.queryByTestId("federated-unwitnessed-warning")).toBeNull();
  });

  it("shows per-member federated server badges in GroupInfo and omits them for local members", async () => {
    const groupId = randomId("g-info");
    const localMember = makeLocalMember(groupId, "local-alice", null);
    const storeRemoteMember = makeLocalMember(groupId, "remote-bob", "bob.example");
    const apiRemoteMember = makeLocalMember(groupId, "remote-carol", null);
    expoRouter.useLocalSearchParams.mockReturnValue({ id: groupId, name: "Mixed Info" });

    await renderWithServices(
      <GroupInfoScreen />,
      mockAppServices({
        groupsApi: {
          listMembers: jest.fn(async () => [
            { userId: localMember.userId, username: localMember.username, role: "admin", joinedAt: new Date().toISOString(), leftAt: null },
            { userId: storeRemoteMember.userId, username: storeRemoteMember.username, role: "member", joinedAt: new Date().toISOString(), leftAt: null },
            { userId: apiRemoteMember.userId, username: apiRemoteMember.username, role: "member", joinedAt: new Date().toISOString(), leftAt: null, serverDomain: "carol.example" },
          ]),
        } as never,
        contactTrust: { status: jest.fn(async (id: string) => trustStatus(id, { verified: true })) } as never,
        groupStore: {
          getGroup: jest.fn(async () => makeGroup(groupId, null)),
          listMembers: jest.fn(async () => [localMember, storeRemoteMember, apiRemoteMember]),
        } as never,
        federatedTrustStore: {
          get: jest.fn(async () => null),
        } as never,
        syncService: { sendGroupControl: jest.fn(async () => undefined) } as never,
      }),
    );

    expect(await screen.findByTestId("group-info-federated-badge")).toBeTruthy();
    expect(await screen.findByTestId("member-federated-remote-bob")).toBeTruthy();
    expect(await screen.findByText("@bob.example")).toBeTruthy();
    expect(await screen.findByTestId("member-federated-remote-carol")).toBeTruthy();
    expect(await screen.findByText("@carol.example")).toBeTruthy();
    expect(screen.queryByTestId("member-federated-local-alice")).toBeNull();
  });
});
