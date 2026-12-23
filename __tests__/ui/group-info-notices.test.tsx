/**
 * Round 2b: Group info — "removed"/"left" notices only after the server accepted the change, and
 * the paused state of a member whose identity key no longer matches the signed member list.
 * Each test builds its own ids and services.
 */
import React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react-native";

import GroupInfoScreen from "@/app/GroupInfo";
import { mockAppServices, randomId, renderWithServices, trustStatus } from "./helpers";

const expoRouter = jest.requireMock("expo-router") as {
  useLocalSearchParams: jest.Mock;
  useRouter: () => { push: jest.Mock; back: jest.Mock; replace: jest.Mock };
};

const member = (username: string, role = "member") => ({
  userId: randomId(username),
  username,
  role,
  joinedAt: new Date().toISOString(),
  leftAt: null,
});

async function render(opts: { members: ReturnType<typeof member>[]; groupsApi?: Record<string, unknown>; rows?: unknown[] }) {
  const groupId = randomId("g");
  expoRouter.useLocalSearchParams.mockReturnValue({ id: groupId, name: "Trip" });
  expoRouter.useRouter().replace.mockClear();
  const sendGroupControl = jest.fn(async () => undefined);
  const listMembers = jest.fn(async () => opts.members);
  await renderWithServices(
    <GroupInfoScreen />,
    mockAppServices({
      groupsApi: { listMembers, ...opts.groupsApi } as never,
      contactTrust: { status: jest.fn(async (id: string) => trustStatus(id, { verified: true })) } as never,
      groupStore: { listMembers: jest.fn(async () => opts.rows ?? []) } as never,
      syncService: { sendGroupControl } as never,
    }),
  );
  return { groupId, sendGroupControl, listMembers };
}

describe("group info notices", () => {
  it("removing a member announces it only after the server accepted the removal", async () => {
    const bob = member("bobby");
    const order: string[] = [];
    const removeMember = jest.fn(async () => void order.push("server"));
    const t = await render({ members: [member("admin", "admin"), bob], groupsApi: { removeMember } });
    t.sendGroupControl.mockImplementation(async () => void order.push("notice"));
    await fireEvent.press(await screen.findByTestId("remove-member-bobby"));
    await waitFor(() => expect(t.sendGroupControl).toHaveBeenCalledWith(t.groupId, "removed", { subjectUserId: bob.userId }));
    expect(removeMember).toHaveBeenCalledWith(t.groupId, bob.userId);
    expect(order).toEqual(["server", "notice"]);
  });

  it("a failed removal sends no notice and shows the error", async () => {
    const removeMember = jest.fn(async () => {
      throw new Error("Removal failed: try again later");
    });
    const t = await render({ members: [member("admin", "admin"), member("bobby")], groupsApi: { removeMember } });
    await fireEvent.press(await screen.findByTestId("remove-member-bobby"));
    expect(await screen.findByText(/Removal failed/)).toBeTruthy();
    expect(t.sendGroupControl).not.toHaveBeenCalled();
  });

  it("leaving sends no notice of our own (members write it from the signed leave) and closes the screen", async () => {
    const leave = jest.fn(async () => undefined);
    const t = await render({ members: [member("me")], groupsApi: { leave } });
    await fireEvent.press(await screen.findByTestId("leave-group"));
    await waitFor(() => expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(tabs)/chats"));
    expect(leave).toHaveBeenCalledWith(t.groupId);
    expect(t.sendGroupControl).not.toHaveBeenCalled();
  });

  it("a failed leave sends nothing and stays on the screen", async () => {
    const leave = jest.fn(async () => {
      throw new Error("Network error while leaving");
    });
    const t = await render({ members: [member("me")], groupsApi: { leave } });
    await fireEvent.press(await screen.findByTestId("leave-group"));
    expect(await screen.findByText(/Network error while leaving/)).toBeTruthy();
    expect(t.sendGroupControl).not.toHaveBeenCalled();
    expect(expoRouter.useRouter().replace).not.toHaveBeenCalled();
  });

  it("marks a member whose identity key changed as paused until checked", async () => {
    const ok = member("olga", "admin");
    const changed = member("mani");
    await render({
      members: [ok, changed],
      rows: [
        { groupId: "x", userId: ok.userId, username: "olga", role: "admin", joinedAt: 1, leftAt: null, authState: "member" },
        { groupId: "x", userId: changed.userId, username: "mani", role: "member", joinedAt: 1, leftAt: null, authState: "member", mikMismatch: true },
      ],
    });
    expect(await screen.findByTestId("member-mik-changed-mani")).toHaveTextContent(/messages paused until you check the safety number/);
    expect(screen.queryByTestId("member-mik-changed-olga")).toBeNull();
  });
});
