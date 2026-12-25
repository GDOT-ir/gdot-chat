import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react-native";

import GroupRoomScreen from "@/app/GroupRoom";
import { GroupInviteBanner } from "@/components/chat/group-invite-banner";
import { GroupAddPolicyCard } from "@/components/privacy/group-add-policy-card";
import { useSettingsStore } from "@/stores/settings-store";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

const expoRouter = jest.requireMock("expo-router") as {
  useLocalSearchParams: jest.Mock;
};

describe("FEAT-29 Option 3: GroupInviteBanner & GroupAddPolicyCard UI", () => {
  beforeEach(() => {
    useSettingsStore.getState().resetTogglesToDefaults();
  });

  it("GroupInviteBanner fires Accept, Leave, and Leave & block callbacks", async () => {
    const onAccept = jest.fn();
    const onLeave = jest.fn();
    const onLeaveAndBlock = jest.fn();
    await render(
      <GroupInviteBanner
        invitedByUserId="stranger-123"
        onAccept={onAccept}
        onLeave={onLeave}
        onLeaveAndBlock={onLeaveAndBlock}
      />,
    );

    expect(screen.getByTestId("group-invite-banner")).toBeTruthy();
    await fireEvent.press(screen.getByTestId("group-invite-accept"));
    await fireEvent.press(screen.getByTestId("group-invite-leave"));
    await fireEvent.press(screen.getByTestId("group-invite-leave-block"));
    expect(onAccept).toHaveBeenCalledTimes(1);
    expect(onLeave).toHaveBeenCalledTimes(1);
    expect(onLeaveAndBlock).toHaveBeenCalledTimes(1);
  });

  it("GroupInviteBanner disables Leave & block when adder is unknown", async () => {
    const onLeaveAndBlock = jest.fn();
    await render(
      <GroupInviteBanner
        invitedByUserId={null}
        onAccept={jest.fn()}
        onLeave={jest.fn()}
        onLeaveAndBlock={onLeaveAndBlock}
      />,
    );
    await fireEvent.press(screen.getByTestId("group-invite-leave-block"));
    expect(onLeaveAndBlock).not.toHaveBeenCalled();
  });

  it("GroupAddPolicyCard switches Everyone / Contacts only / Nobody and shows auto-block toggle", async () => {
    await render(<GroupAddPolicyCard />);
    expect(useSettingsStore.getState().groupAddPolicy).toBe("everyone");
    expect(screen.queryByTestId("settings-group-add-autoblock-switch")).toBeNull();

    await fireEvent.press(screen.getByTestId("settings-group-add-policy-contacts"));
    expect(useSettingsStore.getState().groupAddPolicy).toBe("contacts");
    const autoBlock = screen.getByTestId("settings-group-add-autoblock-switch");
    await fireEvent(autoBlock, "valueChange", true);
    expect(useSettingsStore.getState().autoBlockDisallowedGroupAdder).toBe(true);

    await fireEvent.press(screen.getByTestId("settings-group-add-policy-nobody"));
    expect(useSettingsStore.getState().groupAddPolicy).toBe("nobody");
  });

  it("GroupRoomScreen does not send group read receipts while invite is pending, then sends them after Accept", async () => {
    const groupId = randomId("grp");
    const adderId = randomId("stranger");
    const myId = randomId("me");
    const clientId = randomId("cm");
    let inviteState: "pending" | "accepted" = "pending";

    expoRouter.useLocalSearchParams.mockReturnValue({ id: groupId, name: "Stranger Group" });

    const markGroupMessagesRead = jest.fn(async () => undefined);
    const distributeOwnKey = jest.fn(async () => undefined);
    const requestCatchUp = jest.fn(async () => undefined);
    const setGroupInviteState = jest.fn(async (_gid: string, next: "pending" | "accepted") => {
      inviteState = next;
    });

    const services = mockAppServices({
      messageStore: {
        listByConversation: jest.fn(async () => [
          {
            id: randomId("msg"),
            clientId,
            conversationId: groupId,
            direction: "incoming",
            kind: "text",
            plaintext: "hello from stranger group",
            status: "delivered",
            senderDeviceId: "dev-1",
            senderUserId: adderId,
            serverEnvelopeId: randomId("env"),
            createdAt: Date.now(),
          },
        ]),
      } as never,
      syncService: {
        getGroupReceiptAggregate: jest.fn(async () => null),
        markGroupMessagesRead,
        markMessagesRead: jest.fn(async () => 0),
        setReactionAppliedHandler: jest.fn(),
      } as never,
      identityStore: {
        getLocalIdentity: jest.fn(async () => ({ userId: myId, deviceId: "my-dev" })),
      } as never,
      groupStore: {
        getGroup: jest.fn(async () => ({
          id: groupId,
          inviteState,
          invitedByUserId: adderId,
        })),
        listGroups: jest.fn(async () => [
          { id: groupId, inviteState, invitedByUserId: adderId },
        ]),
        setGroupInviteState,
        touchPreview: jest.fn(async () => undefined),
        listMembers: jest.fn(async () => []),
      } as never,
      groupSenderKeyService: {
        distributeOwnKey,
        requestCatchUp,
      } as never,
      reactionStore: {
        listForConversation: jest.fn(async () => new Map()),
      } as never,
    });

    await renderWithServices(<GroupRoomScreen />, services);

    await waitFor(() => {
      expect(screen.getByTestId("group-invite-banner")).toBeTruthy();
    });
    expect(screen.queryByTestId("group-composer-send-button")).toBeNull();
    expect(markGroupMessagesRead).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByTestId("group-invite-accept"));

    await waitFor(() => {
      expect(setGroupInviteState).toHaveBeenCalledWith(groupId, "accepted");
      expect(distributeOwnKey).toHaveBeenCalledWith(groupId);
      expect(requestCatchUp).toHaveBeenCalledWith(groupId);
      expect(markGroupMessagesRead).toHaveBeenCalledWith(groupId, [
        { clientMessageId: clientId, senderUserId: adderId, senderDeviceId: "dev-1" },
      ]);
    });
    expect(screen.queryByTestId("group-invite-banner")).toBeNull();
  });
});
