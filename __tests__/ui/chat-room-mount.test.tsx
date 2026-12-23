import React from "react";
import { act, screen, waitFor } from "@testing-library/react-native";

import ChatRoomScreen from "@/app/ChatRoom";
import GroupRoomScreen from "@/app/GroupRoom";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

const expoRouter = jest.requireMock("expo-router") as {
  useLocalSearchParams: jest.Mock;
  Stack: { Screen: jest.Mock | ((props: { options?: { title?: string } }) => null) };
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMountEffects() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function makeRoomServices(overrides: {
  listByConversation?: jest.Mock;
  getById?: jest.Mock;
  getGroup?: jest.Mock;
  listMembers?: jest.Mock;
  draftGet?: jest.Mock;
  getLocalIdentity?: jest.Mock;
} = {}) {
  return mockAppServices({
    draftStore: {
      get: overrides.draftGet ?? jest.fn(async () => ""),
      set: jest.fn(async () => undefined),
      clear: jest.fn(async () => undefined),
    } as never,
    messageStore: {
      listByConversation: overrides.listByConversation ?? jest.fn(async () => []),
    } as never,
    conversationStore: {
      getById: overrides.getById ?? jest.fn(async () => null),
    } as never,
    attachmentStore: {
      get: jest.fn(async () => null),
    } as never,
    syncService: {
      sendOutgoing: jest.fn(),
      sendOutgoingMedia: jest.fn(),
      sendGroupOutgoing: jest.fn(),
      sendGroupOutgoingMedia: jest.fn(),
      sendReaction: jest.fn(),
      getGroupReceiptAggregate: jest.fn(async () => null),
      markGroupMessagesRead: jest.fn(async () => undefined),
      setReactionAppliedHandler: jest.fn(),
      retryIdentityQuarantine: jest.fn(),
    } as never,
    signalService: {
      getIdentityTrust: jest.fn(async () => ({ keyChanged: false })),
      acceptNewIdentityKey: jest.fn(),
      getSafetyNumber: jest.fn(async () => "12345678901234567890"),
    } as never,
    identityStore: {
      getLocalIdentity:
        overrides.getLocalIdentity ??
        jest.fn(async () => ({
          userId: randomId("u"),
          deviceId: randomId("d"),
        })),
    } as never,
    groupStore: {
      getGroup: overrides.getGroup ?? jest.fn(async () => null),
      touchPreview: jest.fn(async () => undefined),
      listMembers: overrides.listMembers ?? jest.fn(async () => []),
    } as never,
  });
}

describe("ChatRoom mount & lifecycle edge cases (N4-23)", () => {
  let stackScreenSpy: jest.SpyInstance;

  beforeEach(() => {
    stackScreenSpy = jest.spyOn(expoRouter.Stack, "Screen");
  });

  afterEach(() => {
    stackScreenSpy.mockRestore();
  });

  it("mounts cleanly with an empty conversation (0 messages), rendering header and composer", async () => {
    const chatId = randomId("empty_chat");
    const peerName = `Alice_${randomId("n")}`;
    expoRouter.useLocalSearchParams.mockReturnValue({
      id: chatId,
      name: peerName,
    });

    const listByConversation = jest.fn(async () => []);
    const getById = jest.fn(async () => ({
      id: chatId,
      peerUserId: randomId("peer"),
      peerDeviceId: randomId("dev"),
      peerUsername: peerName,
    }));

    await renderWithServices(
      <ChatRoomScreen />,
      makeRoomServices({ listByConversation, getById }),
    );

    await waitFor(() => {
      expect(screen.getByTestId("chat-composer-input")).toBeTruthy();
      expect(listByConversation).toHaveBeenCalled();
    });
    await flushMountEffects();

    const titles = stackScreenSpy.mock.calls.map(
      (call) => (call[0] as { options?: { title?: string } })?.options?.title,
    );
    expect(titles).toContain(peerName);
  });

  it("mounts safely when contact metadata and route name are missing (null DB lookup)", async () => {
    const chatId = randomId("missing_contact");
    expoRouter.useLocalSearchParams.mockReturnValue({
      id: chatId,
    });

    const getById = jest.fn(async () => null);
    await renderWithServices(<ChatRoomScreen />, makeRoomServices({ getById }));

    await waitFor(() => {
      expect(screen.getByTestId("chat-composer-input")).toBeTruthy();
      expect(getById).toHaveBeenCalledWith(chatId);
    });
    await flushMountEffects();

    const titles = stackScreenSpy.mock.calls.map(
      (call) => (call[0] as { options?: { title?: string } })?.options?.title,
    );
    expect(titles).toContain("Chat");
  });

  it("handles immediate unmount while async initial loads are still pending without crashing", async () => {
    const chatId = randomId("unmount_chat");
    expoRouter.useLocalSearchParams.mockReturnValue({
      id: chatId,
      name: "Pending Peer",
    });

    const messagesDef = deferred<never[]>();
    const convDef = deferred<{
      id: string;
      peerUserId: string;
      peerDeviceId: string;
      peerUsername: string;
    } | null>();
    const draftDef = deferred<string>();
    const identityDef = deferred<{ userId: string; deviceId: string }>();

    const view = await renderWithServices(
      <ChatRoomScreen />,
      makeRoomServices({
        listByConversation: jest.fn(() => messagesDef.promise),
        getById: jest.fn(() => convDef.promise),
        draftGet: jest.fn(() => draftDef.promise),
        getLocalIdentity: jest.fn(() => identityDef.promise),
      }),
    );

    // Unmount immediately before any async lookup settles.
    await view.unmount();

    // Resolve every in-flight promise after unmount and flush microtasks.
    await act(async () => {
      messagesDef.resolve([]);
      convDef.resolve({
        id: chatId,
        peerUserId: randomId("peer"),
        peerDeviceId: randomId("dev"),
        peerUsername: "Pending Peer",
      });
      draftDef.resolve("late draft");
      identityDef.resolve({ userId: randomId("u"), deviceId: randomId("d") });
      await Promise.resolve();
      await Promise.resolve();
    });
  });
});

describe("GroupRoom mount & lifecycle edge cases (N4-23)", () => {
  let stackScreenSpy: jest.SpyInstance;

  beforeEach(() => {
    stackScreenSpy = jest.spyOn(expoRouter.Stack, "Screen");
  });

  afterEach(() => {
    stackScreenSpy.mockRestore();
  });

  it("mounts cleanly with an empty group conversation (0 messages), rendering header and composer", async () => {
    const groupId = randomId("empty_grp");
    const groupName = `Team_${randomId("g")}`;
    expoRouter.useLocalSearchParams.mockReturnValue({
      id: groupId,
      name: groupName,
    });

    const listByConversation = jest.fn(async () => []);
    const getGroup = jest.fn(async () => ({ id: groupId, name: groupName }));

    await renderWithServices(
      <GroupRoomScreen />,
      makeRoomServices({ listByConversation, getGroup }),
    );

    await waitFor(() => {
      expect(screen.getByTestId("group-composer-input")).toBeTruthy();
      expect(listByConversation).toHaveBeenCalled();
    });
    await flushMountEffects();

    const titles = stackScreenSpy.mock.calls.map(
      (call) => (call[0] as { options?: { title?: string } })?.options?.title,
    );
    expect(titles).toContain(groupName);
  });

  it("mounts safely when group metadata and route name are missing (null DB lookup)", async () => {
    const groupId = randomId("missing_grp");
    expoRouter.useLocalSearchParams.mockReturnValue({
      id: groupId,
    });

    const getGroup = jest.fn(async () => null);
    const listMembers = jest.fn(async () => []);

    await renderWithServices(
      <GroupRoomScreen />,
      makeRoomServices({ getGroup, listMembers }),
    );

    await waitFor(() => {
      expect(screen.getByTestId("group-composer-input")).toBeTruthy();
      expect(getGroup).toHaveBeenCalledWith(groupId);
    });
    await flushMountEffects();

    const titles = stackScreenSpy.mock.calls.map(
      (call) => (call[0] as { options?: { title?: string } })?.options?.title,
    );
    expect(titles).toContain("Group");
  });

  it("handles immediate unmount while async initial loads are still pending without crashing", async () => {
    const groupId = randomId("unmount_grp");
    expoRouter.useLocalSearchParams.mockReturnValue({
      id: groupId,
      name: "Pending Group",
    });

    const messagesDef = deferred<never[]>();
    const groupDef = deferred<{ id: string; name: string } | null>();
    const membersDef = deferred<never[]>();
    const draftDef = deferred<string>();
    const identityDef = deferred<{ userId: string; deviceId: string }>();

    const view = await renderWithServices(
      <GroupRoomScreen />,
      makeRoomServices({
        listByConversation: jest.fn(() => messagesDef.promise),
        getGroup: jest.fn(() => groupDef.promise),
        listMembers: jest.fn(() => membersDef.promise),
        draftGet: jest.fn(() => draftDef.promise),
        getLocalIdentity: jest.fn(() => identityDef.promise),
      }),
    );

    // Unmount immediately before any async lookup settles.
    await view.unmount();

    // Resolve every in-flight promise after unmount and flush microtasks.
    await act(async () => {
      messagesDef.resolve([]);
      groupDef.resolve({ id: groupId, name: "Pending Group" });
      membersDef.resolve([]);
      draftDef.resolve("late group draft");
      identityDef.resolve({ userId: randomId("u"), deviceId: randomId("d") });
      await Promise.resolve();
      await Promise.resolve();
    });
  });
});
