import React from "react";
import { render, waitFor } from "@testing-library/react-native";

import { SafeRouteBridge } from "@/components/navigation/safe-route-bridge";
import { MemoryNotificationRouteStore } from "@/lib/db/notification-route-store";
import { safeRouteGate } from "@/lib/navigation/safe-route-gate";
import { MessageNotificationCoordinator } from "@/lib/notifications/message-notifications";
import { redirectSystemPath } from "@/app/+native-intent";

const mockPush = jest.fn();
let mockPathname = "/lock";
jest.mock("expo-router", () => ({
  useRouter: () => ({ push: mockPush, replace: jest.fn(), back: jest.fn() }),
  usePathname: () => mockPathname,
}));

let mockLaunchToken: string | null = null;
let mockTapListener: ((event: { token: string }) => void) | null = null;
jest.mock("gdot-background-sync", () => ({
  __esModule: true,
  default: {
    getLaunchNotificationToken: () => {
      const tok = mockLaunchToken;
      mockLaunchToken = null;
      return tok;
    },
    addListener: (_event: string, listener: (event: { token: string }) => void) => {
      mockTapListener = listener;
      return {
        remove: () => {
          mockTapListener = null;
        },
      };
    },
  },
}));

let mockIsUnlocked = false;
let mockDbReady = false;
jest.mock("@/lib/providers/app-lock-provider", () => ({
  useAppLock: () => ({ isUnlocked: mockIsUnlocked, dbReady: mockDbReady }),
}));

const mockRouteStore = new MemoryNotificationRouteStore();
const mockConversationIds = new Set<string>();
const mockGroupIds = new Set<string>();

jest.mock("@/lib/services/app-services-context", () => ({
  useAppServices: () => ({
    appLockStore: {
      get isUnlocked() {
        return mockIsUnlocked;
      },
    },
    db: { isOpen: () => mockDbReady },
    notificationRouteStore: mockRouteStore,
    conversationStore: {
      getById: async (id: string) => (mockConversationIds.has(id) ? { id } : null),
    },
    groupStore: {
      getGroup: async (id: string) => (mockGroupIds.has(id) ? { id } : null),
    },
  }),
}));

const CONV_ID = "11111111-2222-3333-4444-555555555555";
const GROUP_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

describe("SafeRouteBridge UI (FEAT-26 + FEAT-28)", () => {
  beforeEach(async () => {
    mockPush.mockClear();
    mockPathname = "/lock";
    mockIsUnlocked = false;
    mockDbReady = false;
    mockLaunchToken = null;
    mockTapListener = null;
    mockConversationIds.clear();
    mockGroupIds.clear();
    safeRouteGate.clearPending();
    await mockRouteStore.clear();
  });

  it("holds 1:1 notification tap behind lock screen and navigates after unlock", async () => {
    mockConversationIds.add(CONV_ID);
    const token = await mockRouteStore.create({ kind: "conversation", id: CONV_ID });
    mockLaunchToken = token;

    const view = await render(<SafeRouteBridge />);
    expect(mockPush).not.toHaveBeenCalled();

    mockIsUnlocked = true;
    mockDbReady = true;
    mockPathname = "/(tabs)/chats";
    await view.rerender(<SafeRouteBridge />);

    await waitFor(() => {
      expect(mockPush).toHaveBeenCalledWith({
        pathname: "/ChatRoom",
        params: { id: CONV_ID },
      });
    });
  });

  it("maintains parity for group notification taps after unlock", async () => {
    mockGroupIds.add(GROUP_ID);
    const token = await mockRouteStore.create({ kind: "group", id: GROUP_ID });

    const view = await render(<SafeRouteBridge />);
    mockTapListener?.({ token });
    expect(mockPush).not.toHaveBeenCalled();

    mockIsUnlocked = true;
    mockDbReady = true;
    mockPathname = "/(tabs)/chats";
    await view.rerender(<SafeRouteBridge />);

    await waitFor(() => {
      expect(mockPush).toHaveBeenCalledWith({
        pathname: "/GroupRoom",
        params: { id: GROUP_ID },
      });
    });
  });

  it("falls back to chat list for an unknown notification token", async () => {
    mockLaunchToken = "UnknownToken0123456789";
    mockIsUnlocked = true;
    mockDbReady = true;
    mockPathname = "/(tabs)/chats";

    await render(<SafeRouteBridge />);

    await waitFor(() => {
      expect(mockPush).toHaveBeenCalledWith({ pathname: "/(tabs)/chats" });
    });
  });

  it("rejects sensitive deep links and malformed params before navigation", () => {
    expect(redirectSystemPath({ path: "gdotchat://link-approve?x=1", initial: true })).toBe("/");
    expect(redirectSystemPath({ path: "gdotchat://about?doc=bogus", initial: true })).toBe("/");
    expect(safeRouteGate.hasPending()).toBe(false);
    expect(mockPush).not.toHaveBeenCalled();
  });

  it("routes post-decrypt coalesced 1:1 and group notifications through unlock to exact rooms", async () => {
    mockConversationIds.add(CONV_ID);
    mockGroupIds.add(GROUP_ID);
    const posted: { tag: string; token: string | null; replaceGeneric: boolean }[] = [];
    const coordinator = new MessageNotificationCoordinator({
      isDbOpen: () => true,
      isUnlocked: () => true,
      isNotificationsEnabled: () => true,
      routeStore: mockRouteStore,
      native: {
        showCoalescedLocalNotification: async (_title, _body, tag, token, replaceGeneric) => {
          posted.push({ tag, token: token ?? null, replaceGeneric: Boolean(replaceGeneric) });
          return true;
        },
        cancelLocalNotification: async () => true,
        cancelGenericPendingNotification: async () => true,
      },
    });
    coordinator.setAppInForeground(false);

    // 1:1 message notification -> tap while locked -> unlock -> ChatRoom
    await coordinator.notifyIncomingMessage({ kind: "conversation", id: CONV_ID });
    expect(posted).toHaveLength(1);
    expect(posted[0]!.replaceGeneric).toBe(true);
    expect(posted[0]!.tag).not.toContain(CONV_ID);
    mockLaunchToken = posted[0]!.token;

    const view1 = await render(<SafeRouteBridge />);
    expect(mockPush).not.toHaveBeenCalled();
    mockIsUnlocked = true;
    mockDbReady = true;
    mockPathname = "/(tabs)/chats";
    await view1.rerender(<SafeRouteBridge />);
    await waitFor(() => {
      expect(mockPush).toHaveBeenCalledWith({
        pathname: "/ChatRoom",
        params: { id: CONV_ID },
      });
    });

    // Group message notification -> tap while locked -> unlock -> GroupRoom
    mockPush.mockClear();
    mockIsUnlocked = false;
    mockDbReady = false;
    mockPathname = "/lock";
    await coordinator.notifyIncomingMessage({ kind: "group", id: GROUP_ID });
    expect(posted).toHaveLength(2);
    expect(posted[1]!.tag).not.toContain(GROUP_ID);
    expect(posted[1]!.tag).not.toBe(posted[0]!.tag);

    mockTapListener?.({ token: posted[1]!.token! });
    expect(mockPush).not.toHaveBeenCalled();
    mockIsUnlocked = true;
    mockDbReady = true;
    mockPathname = "/(tabs)/chats";
    await view1.rerender(<SafeRouteBridge />);
    await waitFor(() => {
      expect(mockPush).toHaveBeenCalledWith({
        pathname: "/GroupRoom",
        params: { id: GROUP_ID },
      });
    });
  });
});
