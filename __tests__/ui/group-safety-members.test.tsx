/**
 * Group safety numbers, the legacy confirm screen, and an unauthorized-member warning.
 * Each test builds its own ids and services.
 */
import React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react-native";

import GroupInfoScreen from "@/app/GroupInfo";
import GroupRoomScreen from "@/app/GroupRoom";
import GroupMembershipConfirmScreen from "@/app/group-membership-confirm";
import { UNAUTHORIZED_MEMBER_TEXT } from "@/lib/identity/group-membership";
import { useSettingsStore } from "@/stores/settings-store";
import { mockAppServices, mockIdentityAlerts, randomId, renderWithServices, trustStatus } from "./helpers";

const expoRouter = jest.requireMock("expo-router") as {
  useLocalSearchParams: jest.Mock;
  useRouter: () => { push: jest.Mock; back: jest.Mock; replace: jest.Mock };
};

describe("group member verification", () => {
  beforeEach(() => {
    expoRouter.useRouter().push.mockClear();
    useSettingsStore.setState({ toggles: {} });
  });

  it("lists each member's verification state and opens the safety number screen", async () => {
    const groupId = randomId("g");
    const verified = { userId: randomId("v"), username: "vera", role: "admin", joinedAt: new Date().toISOString(), leftAt: null };
    const fresh = { userId: randomId("n"), username: "nina", role: "member", joinedAt: new Date().toISOString(), leftAt: null };
    const changed = { userId: randomId("c"), username: "cyrus", role: "member", joinedAt: new Date().toISOString(), leftAt: null };
    expoRouter.useLocalSearchParams.mockReturnValue({ id: groupId, name: "Trip" });
    const statuses = new Map([
      [verified.userId, trustStatus(verified.userId, { verified: true })],
      [fresh.userId, trustStatus(fresh.userId, { verified: false })],
      [changed.userId, trustStatus(changed.userId, { mikChanged: true, verified: false })],
    ]);
    await renderWithServices(
      <GroupInfoScreen />,
      mockAppServices({
        groupsApi: { listMembers: jest.fn(async () => [verified, fresh, changed]) } as never,
        contactTrust: { status: jest.fn(async (id: string) => statuses.get(id)!) } as never,
      }),
    );
    expect(await screen.findByTestId("member-verify-vera")).toHaveTextContent("Verified");
    expect(screen.getByTestId("member-verify-nina")).toHaveTextContent("Not verified");
    expect(screen.getByTestId("member-verify-cyrus")).toHaveTextContent("Key changed");
    await fireEvent.press(screen.getByTestId("member-safety-nina"));
    expect(expoRouter.useRouter().push).toHaveBeenCalledWith({ pathname: "/safety-number", params: { peerUserId: fresh.userId } });
  });

  it("shows a server-only (quarantined) member as unauthorized and offers no Remove for them", async () => {
    const groupId = randomId("g");
    const ok = { userId: randomId("ok"), username: "olga", role: "admin", joinedAt: new Date().toISOString(), leftAt: null };
    const ghost = { userId: randomId("gh"), username: "ghosty", role: "member", joinedAt: new Date().toISOString(), leftAt: null };
    expoRouter.useLocalSearchParams.mockReturnValue({ id: groupId, name: "Trip" });
    await renderWithServices(
      <GroupInfoScreen />,
      mockAppServices({
        groupsApi: { listMembers: jest.fn(async () => [ok, ghost]) } as never,
        contactTrust: { status: jest.fn(async (id: string) => trustStatus(id, { verified: true })) } as never,
        groupStore: {
          listMembers: jest.fn(async () => [
            { groupId, userId: ok.userId, username: "olga", role: "admin", joinedAt: 1, leftAt: null, authState: "member" },
            { groupId, userId: ghost.userId, username: "ghosty", role: "member", joinedAt: 1, leftAt: null, authState: "quarantine" },
          ]),
        } as never,
      }),
    );
    expect(await screen.findByTestId("member-unauthorized-ghosty")).toHaveTextContent(/Not approved by an admin/);
    expect(screen.queryByTestId("member-verify-ghosty")).toBeNull();
    expect(screen.queryByTestId("remove-member-ghosty")).toBeNull();
    expect(screen.getByTestId("member-verify-olga")).toHaveTextContent("Verified");
    expect(screen.getByTestId("remove-member-olga")).toBeTruthy();
  });

  it("leaving a group whose members are not confirmed shows why and stays on the screen", async () => {
    const groupId = randomId("g");
    const me = { userId: randomId("me"), username: "me", role: "admin", joinedAt: new Date().toISOString(), leftAt: null };
    expoRouter.useLocalSearchParams.mockReturnValue({ id: groupId, name: "Trip" });
    expoRouter.useRouter().replace.mockClear();
    const leave = jest.fn(async () => {
      throw new Error("This group's members are not confirmed yet. An admin has to confirm them first.");
    });
    await renderWithServices(
      <GroupInfoScreen />,
      mockAppServices({
        groupsApi: { listMembers: jest.fn(async () => [me]), leave } as never,
        contactTrust: { status: jest.fn(async (id: string) => trustStatus(id, { verified: true })) } as never,
        groupStore: { listMembers: jest.fn(async () => []) } as never,
        syncService: { sendGroupControl: jest.fn(async () => undefined) } as never,
      }),
    );
    await fireEvent.press(await screen.findByTestId("leave-group"));
    expect(await screen.findByText(/not confirmed yet/)).toBeTruthy();
    expect(leave).toHaveBeenCalledWith(groupId);
    expect(expoRouter.useRouter().replace).not.toHaveBeenCalled();
  });

  it("highlights unverified members on the confirm screen and leaves them unchecked", async () => {
    const groupId = randomId("g");
    const me = randomId("me");
    expoRouter.useLocalSearchParams.mockReturnValue({ id: groupId });
    const members = [
      { userId: me, username: "me", role: "admin", joinedAt: new Date().toISOString(), leftAt: null },
      { userId: randomId("ok"), username: "oli", role: "member", joinedAt: new Date().toISOString(), leftAt: null },
      { userId: randomId("new"), username: "ghost", role: "member", joinedAt: new Date().toISOString(), leftAt: null },
    ];
    await renderWithServices(
      <GroupMembershipConfirmScreen />,
      mockAppServices({
        groupsApi: { listMembers: jest.fn(async () => members) } as never,
        contactTrust: {
          status: jest.fn(async (id: string) =>
            trustStatus(id, { verified: id !== members[2]!.userId, mikChanged: false }),
          ),
        } as never,
        ownIdentityStore: { get: jest.fn(async () => ({ userId: me })) } as never,
      }),
    );
    expect(await screen.findByTestId("confirm-state-oli")).toHaveTextContent("Verified");
    expect(screen.getByTestId("confirm-state-ghost")).toHaveTextContent("Not verified");
    expect(screen.getByTestId("confirm-member-ghost")).toHaveTextContent(/○\s*ghost/);
    expect(screen.getByTestId("confirm-member-oli")).toHaveTextContent(/✓/);
  });

  it("shows an unauthorized-member warning and not the sender's text", async () => {
    const groupId = randomId("g");
    expoRouter.useLocalSearchParams.mockReturnValue({ id: groupId, name: "Trip" });
    await renderWithServices(
      <GroupRoomScreen />,
      mockAppServices({
        messageStore: {
          listByConversation: jest.fn(async () => [
            {
              id: randomId("m"),
              clientId: `unauth:${groupId}:x`,
              conversationId: groupId,
              direction: "incoming",
              kind: "text",
              plaintext: UNAUTHORIZED_MEMBER_TEXT,
              status: "delivered",
              senderDeviceId: "system",
              createdAt: Date.now(),
            },
          ]),
        } as never,
        groupStore: {
          getGroup: jest.fn(async () => ({ id: groupId, membershipConfirmed: true, myRole: "member" })),
          listMembers: jest.fn(async () => []),
          touchPreview: jest.fn(),
        } as never,
        syncService: {
          sendGroupOutgoing: jest.fn(),
          sendGroupOutgoingMedia: jest.fn(),
          sendReaction: jest.fn(),
          getGroupReceiptAggregate: jest.fn(async () => null),
          markGroupMessagesRead: jest.fn(),
          setReactionAppliedHandler: jest.fn(),
        } as never,
        identityStore: { getLocalIdentity: jest.fn(async () => ({ userId: randomId("u"), deviceId: randomId("d") })) } as never,
      }),
    );
    expect(await screen.findByText(UNAUTHORIZED_MEMBER_TEXT)).toBeTruthy();
    expect(screen.queryByText(/secret from the ghost/)).toBeNull();
  });

  it("writes one key-change line and no line when a member only adds a device", async () => {
    const groupId = randomId("g");
    const memberId = randomId("m");
    expoRouter.useLocalSearchParams.mockReturnValue({ id: groupId, name: "Trip" });
    const alerts = mockIdentityAlerts();
    alerts.raise({ kind: "contact_identity_key_changed", userId: memberId, key: "k1", detail: "rotated" });
    const insertSystemNotice = jest.fn(async (_groupId: string, text: string, _key: string) => undefined);
    await renderWithServices(
      <GroupRoomScreen />,
      mockAppServices({
        identityAlerts: alerts,
        groupSenderKeyService: { insertSystemNotice, setLocalIdentity: jest.fn(), rotateOwnSenderKey: jest.fn() } as never,
        groupStore: {
          getGroup: jest.fn(async () => ({ id: groupId, membershipConfirmed: true, myRole: "member" })),
          listMembers: jest.fn(async () => [{ userId: memberId, username: "mina", role: "member", leftAt: null }]),
          touchPreview: jest.fn(),
        } as never,
        messageStore: { listByConversation: jest.fn(async () => []) } as never,
        syncService: {
          sendGroupOutgoing: jest.fn(),
          sendGroupOutgoingMedia: jest.fn(),
          sendReaction: jest.fn(),
          getGroupReceiptAggregate: jest.fn(async () => null),
          markGroupMessagesRead: jest.fn(),
          setReactionAppliedHandler: jest.fn(),
        } as never,
        identityStore: { getLocalIdentity: jest.fn(async () => ({ userId: randomId("me"), deviceId: randomId("d") })) } as never,
      }),
    );
    await waitFor(() =>
      expect(insertSystemNotice).toHaveBeenCalledWith(
        groupId,
        "mina's safety number changed.",
        expect.stringContaining("keychg:"),
      ),
    );
    alerts.raise({ kind: "contact_device_added", userId: memberId, key: "dev1", detail: "phone" });
    await waitFor(() => expect(insertSystemNotice.mock.calls.length).toBeGreaterThan(0));
    expect(insertSystemNotice.mock.calls.some((c) => c[1].toLowerCase().includes("device"))).toBe(false);
  });
});
