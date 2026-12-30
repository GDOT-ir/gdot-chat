import React from "react";
import { screen, waitFor } from "@testing-library/react-native";

import ChatsScreen from "@/app/(tabs)/chats";
import GroupInfoScreen from "@/app/GroupInfo";
import type { LocalGroup, LocalGroupMember } from "@/lib/db/group-store";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

const expoRouter = jest.requireMock("expo-router") as {
  useLocalSearchParams: jest.Mock;
};

describe("E2EE group title & member_profile UI (SEC-71 + Option 3 + kt_failed)", () => {
  it("shows real E2EE group title in ChatsScreen and Group <8hex> only while waiting", async () => {
    const namedId = "11111111-aaaa-4111-8111-111111111111";
    const waitingId = "22222222-bbbb-4222-8222-222222222222";
    const nowIso = new Date().toISOString();

    const services = mockAppServices({
      conversationStore: {
        listAll: jest.fn(async () => []),
      } as never,
      groupsApi: {
        listMine: jest.fn(async () => ({
          items: [
            { id: namedId, encryptedMetadataBase64: null, createdByUserId: randomId("u"), createdAt: nowIso, myRole: "admin", lastActivityAt: nowIso },
            { id: waitingId, encryptedMetadataBase64: null, createdByUserId: randomId("u"), createdAt: nowIso, myRole: "member", lastActivityAt: nowIso },
          ],
          nextCursor: null,
        })),
      } as never,
      groupStore: {
        listGroups: jest.fn(async (): Promise<LocalGroup[]> => [
          {
            id: namedId,
            encryptedMetadata: null,
            title: "Secret Citadel",
            titleUpdatedAt: Date.now(),
            titleActorUserId: randomId("u"),
            createdByUserId: randomId("u"),
            createdAt: Date.now(),
            myRole: "admin",
            lastMessagePreview: "",
            lastMessageAt: Date.now(),
            unreadCount: 0,
          },
          {
            // Synced locally, title not received yet: falls back to "Group <8hex>".
            id: waitingId,
            encryptedMetadata: null,
            title: null,
            createdByUserId: randomId("u"),
            createdAt: Date.now(),
            myRole: "member",
            lastMessagePreview: "",
            lastMessageAt: Date.now(),
            unreadCount: 0,
          },
        ]),
      } as never,
    });

    await renderWithServices(<ChatsScreen />, services);

    await waitFor(() => {
      expect(screen.getByText("Secret Citadel")).toBeTruthy();
    });
    expect(screen.getByText("Group 22222222")).toBeTruthy();
  });

  it("GroupInfo prefers local 1:1 name (Option 3) and displays kt_failed warning badge", async () => {
    const groupId = randomId("grp");
    const aliceId = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
    const malloryId = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
    const nowIso = new Date().toISOString();
    expoRouter.useLocalSearchParams.mockReturnValue({ id: groupId });

    const localMembers: LocalGroupMember[] = [
      {
        groupId,
        userId: aliceId,
        username: "alice_e2ee",
        usernameSource: "kt_verified",
        usernameUpdatedAt: 1000,
        role: "member",
        joinedAt: Date.now(),
        leftAt: null,
        serverDomain: "peer-a.example",
      },
      {
        groupId,
        userId: malloryId,
        username: "fake_bob",
        usernameSource: "kt_failed",
        usernameUpdatedAt: 1000,
        role: "member",
        joinedAt: Date.now(),
        leftAt: null,
        serverDomain: "peer-b.example",
      },
    ];

    const services = mockAppServices({
      groupsApi: {
        listMembers: jest.fn(async () => [
          { userId: aliceId, username: "aaaaaaaa@peer-a.example", role: "member", joinedAt: nowIso, leftAt: null, serverDomain: "peer-a.example" },
          { userId: malloryId, username: "bbbbbbbb@peer-b.example", role: "member", joinedAt: nowIso, leftAt: null, serverDomain: "peer-b.example" },
        ]),
      } as never,
      groupStore: {
        getGroup: jest.fn(async (): Promise<LocalGroup> => ({
          id: groupId,
          encryptedMetadata: null,
          title: "Verified Room",
          createdByUserId: aliceId,
          createdAt: Date.now(),
          myRole: "admin",
          lastMessagePreview: "",
          lastMessageAt: Date.now(),
          unreadCount: 0,
        })),
        listMembers: jest.fn(async () => localMembers),
      } as never,
      conversationStore: {
        listAll: jest.fn(async () => [
          {
            id: randomId("conv"),
            peerUserId: aliceId,
            peerUsername: "alice_saved_1to1",
            peerDeviceId: randomId("dev"),
            lastMessagePreview: "",
            lastMessageAt: Date.now(),
            unreadCount: 0,
          },
        ]),
      } as never,
      groupMemberKtVerifier: {
        verifyMembers: jest.fn(async () => undefined),
      } as never,
    });

    await renderWithServices(<GroupInfoScreen />, services);

    await waitFor(() => {
      // Option 3: local 1:1 name wins over E2EE self-attested name.
      expect(screen.getByTestId(`member-label-${aliceId}`)).toHaveTextContent("alice_saved_1to1 · member");
      // kt_failed: shows fallback + warning banner.
      expect(screen.getByTestId(`member-label-${malloryId}`)).toHaveTextContent("bbbbbbbb@peer-b.example · member");
      expect(screen.getByTestId(`member-kt-failed-${malloryId}`)).toBeTruthy();
    });
  });
});
