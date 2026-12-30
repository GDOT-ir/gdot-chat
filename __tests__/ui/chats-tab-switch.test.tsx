import React from "react";
import { act, screen, waitFor } from "@testing-library/react-native";

import ChatsScreen from "@/app/(tabs)/chats";
import { appLockStore } from "@/lib/session/app-lock-store";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

type FocusListener = () => void;
const mockFocusState = {
  focused: true,
  listeners: new Set<FocusListener>(),
  set(focused: boolean) {
    this.focused = focused;
    for (const l of [...this.listeners]) l();
  },
};

jest.mock("expo-router", () => {
  const React = require("react");
  const router = { push: jest.fn(), replace: jest.fn(), back: jest.fn(), canGoBack: jest.fn(() => true) };
  return {
    useRouter: () => router,
    useLocalSearchParams: jest.fn(() => ({})),
    usePathname: jest.fn(() => "/"),
    useSegments: jest.fn(() => []),
    Link: ({ children }: { children: import("react").ReactNode }) => children,
    Stack: { Screen: () => null },
    router,
    useFocusEffect: (cb: () => void | (() => void)) => {
      const [, force] = React.useReducer((n: number) => n + 1, 0);
      React.useEffect(() => {
        const l = () => force();
        mockFocusState.listeners.add(l);
        return () => {
          mockFocusState.listeners.delete(l);
        };
      }, []);
      const focused = mockFocusState.focused;
      React.useEffect(() => {
        if (!focused) return undefined;
        const cleanup = cb();
        return typeof cleanup === "function" ? cleanup : undefined;
      }, [cb, focused]);
    },
    useNavigation: () => ({ dispatch: jest.fn(), addListener: jest.fn(() => jest.fn()), isFocused: () => true }),
    usePreventRemove: () => undefined,
    DarkTheme: { dark: true, colors: {} },
    DefaultTheme: { dark: false, colors: {} },
  };
});

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function dm(name: string, over: Record<string, unknown> = {}) {
  return {
    id: randomId("chat"),
    peerUserId: randomId("uid"),
    peerUsername: name,
    peerDeviceId: randomId("dev"),
    lastMessagePreview: "hello " + name,
    lastMessageAt: Date.now(),
    unreadCount: 0,
    ...over,
  };
}

function localGroup(over: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    id: randomId("grp"),
    encryptedMetadata: null,
    createdByUserId: randomId("creator"),
    createdAt: now,
    myRole: "member",
    lastMessagePreview: "",
    lastMessageAt: now,
    unreadCount: 0,
    inviteState: "accepted",
    title: null,
    ...over,
  };
}

function summaryOf(g: { id: string; createdAt: number; lastMessageAt: number }) {
  return {
    id: g.id,
    encryptedMetadataBase64: null,
    createdByUserId: "creator",
    createdAt: new Date(g.createdAt).toISOString(),
    lastActivityAt: new Date(g.lastMessageAt).toISOString(),
    memberCount: 2,
    myRole: "member",
    homeServerDomain: null,
  };
}

function makeServices(opts: {
  conversations?: Record<string, unknown>[];
  localGroups?: Record<string, unknown>[];
  listMine?: jest.Mock;
  me?: string;
}) {
  const conversations = opts.conversations ?? [];
  const localGroups = opts.localGroups ?? [];
  const listGroups = jest.fn(async () => localGroups.map((g) => ({ ...g })));
  const syncFromSummaries = jest.fn(async () => []);
  const services = mockAppServices({
    conversationStore: {
      listAll: jest.fn(async () => conversations.map((c) => ({ ...c }))),
    } as never,
    groupsApi: {
      listMine: opts.listMine ?? jest.fn(async () => ({ items: [], nextCursor: null })),
    } as never,
    groupStore: {
      listGroups,
      listMembers: jest.fn(async () => []),
      getGroup: jest.fn(async () => null),
    } as never,
    groupSyncService: { syncFromSummaries } as never,
    identityStore: {
      getLocalIdentity: jest.fn(async () => (opts.me ? { userId: opts.me, deviceId: "d" } : null)),
    } as never,
  });
  return { services, listGroups, syncFromSummaries, conversations, localGroups };
}

async function blurAndFocus() {
  await act(async () => {
    mockFocusState.set(false);
  });
  await act(async () => {
    mockFocusState.set(true);
  });
}

const spinner = () => screen.queryAllByTestId("chats-loading").length;

beforeEach(() => {
  mockFocusState.focused = true;
  appLockStore.unlock();
});

describe("ChatsScreen tab switching", () => {
  it("shows the spinner only on the very first load while /groups is pending", async () => {
    const d = deferred<{ items: unknown[]; nextCursor: null }>();
    const ctx = makeServices({ listMine: jest.fn(() => d.promise) });
    const local = deferred<Record<string, unknown>[]>();
    ctx.listGroups.mockImplementation(() => local.promise);
    await renderWithServices(<ChatsScreen />, ctx.services);
    await waitFor(() => expect(ctx.listGroups).toHaveBeenCalled());
    expect(spinner()).toBeGreaterThan(0);
    await act(async () => {
      local.resolve([]);
    });
    await act(async () => {
      d.resolve({ items: [], nextCursor: null });
    });
    await waitFor(() => expect(spinner()).toBe(0));
  });

  it("keeps existing chats visible on refocus while /groups is pending (zero groups)", async () => {
    const peer = "peer_" + randomId("n");
    const pending: Deferred<{ items: unknown[]; nextCursor: null }>[] = [];
    const listMine = jest.fn(() => {
      const d = deferred<{ items: unknown[]; nextCursor: null }>();
      pending.push(d);
      return d.promise;
    });
    const { services } = makeServices({ conversations: [dm(peer)], listMine });
    await renderWithServices(<ChatsScreen />, services);
    await act(async () => {
      pending[0]!.resolve({ items: [], nextCursor: null });
    });
    await waitFor(() => expect(screen.getByText(peer)).toBeTruthy());

    await blurAndFocus();
    expect(pending.length).toBeGreaterThan(1);
    expect(screen.getByText(peer)).toBeTruthy();
    expect(spinner()).toBe(0);
    await act(async () => {
      pending[pending.length - 1]!.resolve({ items: [], nextCursor: null });
    });
    expect(screen.getByText(peer)).toBeTruthy();
  });

  it("keeps existing chats and groups visible on refocus while /groups is pending (some groups)", async () => {
    const peer = "peer_" + randomId("n");
    const title = "Group_" + randomId("t");
    const g = localGroup({ title });
    const pending: Deferred<{ items: unknown[]; nextCursor: null }>[] = [];
    const listMine = jest.fn(() => {
      const d = deferred<{ items: unknown[]; nextCursor: null }>();
      pending.push(d);
      return d.promise;
    });
    const { services } = makeServices({ conversations: [dm(peer)], localGroups: [g], listMine });
    await renderWithServices(<ChatsScreen />, services);
    await act(async () => {
      pending[0]!.resolve({ items: [summaryOf(g as never)], nextCursor: null });
    });
    await waitFor(() => expect(screen.getByText(title)).toBeTruthy());

    await blurAndFocus();
    expect(screen.getByText(peer)).toBeTruthy();
    expect(screen.getByText(title)).toBeTruthy();
    expect(spinner()).toBe(0);
  });

  it("renders local conversations and local groups before /groups answers, hiding pending invites", async () => {
    const peer = "peer_" + randomId("n");
    const okTitle = "Ok_" + randomId("t");
    const inviteTitle = "Invite_" + randomId("t");
    const ok = localGroup({ title: okTitle });
    const invite = localGroup({ title: inviteTitle, inviteState: "pending" });
    const d = deferred<{ items: unknown[]; nextCursor: null }>();
    const { services } = makeServices({
      conversations: [dm(peer)],
      localGroups: [ok, invite],
      listMine: jest.fn(() => d.promise),
    });
    await renderWithServices(<ChatsScreen />, services);
    await waitFor(() => expect(screen.getByText(peer)).toBeTruthy());
    await waitFor(() => expect(screen.getByText(okTitle)).toBeTruthy());
    expect(screen.queryByText(inviteTitle)).toBeTruthy(); // request area only
    expect(screen.getAllByText("Group invite request")).toHaveLength(1);
    expect(spinner()).toBe(0);
  });

  it("keeps the list when an offline refresh fails, and adds a first group on a later success", async () => {
    const peer = "peer_" + randomId("n");
    const title = "Later_" + randomId("t");
    const g = localGroup({ title });
    const listMine = jest
      .fn()
      .mockResolvedValueOnce({ items: [], nextCursor: null })
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementation(async () => ({ items: [summaryOf(g as never)], nextCursor: null }));
    const ctx = makeServices({ conversations: [dm(peer)], listMine });
    await renderWithServices(<ChatsScreen />, ctx.services);
    await waitFor(() => expect(screen.getByText(peer)).toBeTruthy());

    await blurAndFocus();
    await waitFor(() => expect(listMine).toHaveBeenCalledTimes(2));
    expect(screen.getByText(peer)).toBeTruthy();
    expect(spinner()).toBe(0);

    ctx.localGroups.push(g);
    await blurAndFocus();
    await waitFor(() => expect(screen.getByText(title)).toBeTruthy());
    expect(screen.getByText(peer)).toBeTruthy();
  });

  it("survives rapid repeated switches", async () => {
    const peer = "peer_" + randomId("n");
    const { services } = makeServices({ conversations: [dm(peer)] });
    await renderWithServices(<ChatsScreen />, services);
    await waitFor(() => expect(screen.getByText(peer)).toBeTruthy());
    for (let i = 0; i < 6; i++) {
      await blurAndFocus();
      expect(screen.getByText(peer)).toBeTruthy();
      expect(spinner()).toBe(0);
    }
  });

  it("does not rebuild rows on an identical refresh, but updates changed previews, unread, deletions", async () => {
    const peer = "peer_" + randomId("n");
    const gone = "gone_" + randomId("n");
    const a = dm(peer);
    const b = dm(gone);
    const ctx = makeServices({ conversations: [a, b] });
    await renderWithServices(<ChatsScreen />, ctx.services);
    await waitFor(() => expect(screen.getByText(peer)).toBeTruthy());
    const listGroupsBefore = ctx.listGroups.mock.calls.length;

    await blurAndFocus();
    await waitFor(() => expect(ctx.listGroups.mock.calls.length).toBeGreaterThan(listGroupsBefore));
    expect(screen.getByText("hello " + peer)).toBeTruthy();

    ctx.conversations[0] = { ...a, lastMessagePreview: "changed preview", unreadCount: 7 };
    ctx.conversations.splice(1, 1);
    await blurAndFocus();
    await waitFor(() => expect(screen.getByText("changed preview")).toBeTruthy());
    expect(screen.getByText("7")).toBeTruthy();
    await waitFor(() => expect(screen.queryByText(gone)).toBeNull());
  });

  it("clears on lock and ignores a late /groups response from before the lock", async () => {
    const peer = "peer_" + randomId("n");
    const title = "Late_" + randomId("t");
    const g = localGroup({ title });
    const pending: Deferred<{ items: unknown[]; nextCursor: null }>[] = [];
    const listMine = jest.fn(() => {
      const d = deferred<{ items: unknown[]; nextCursor: null }>();
      pending.push(d);
      return d.promise;
    });
    const ctx = makeServices({ conversations: [dm(peer)], localGroups: [g], listMine });
    await renderWithServices(<ChatsScreen />, ctx.services);
    await act(async () => {
      pending[0]!.resolve({ items: [summaryOf(g as never)], nextCursor: null });
    });
    await waitFor(() => expect(screen.getByText(title)).toBeTruthy());

    await blurAndFocus();
    const late = pending[pending.length - 1]!;
    await act(async () => {
      appLockStore.lock();
    });
    await waitFor(() => expect(screen.queryByText(peer)).toBeNull());
    expect(screen.queryByText(title)).toBeNull();
    await act(async () => {
      late.resolve({ items: [summaryOf(g as never)], nextCursor: null });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.queryByText(peer)).toBeNull();
    expect(screen.queryByText(title)).toBeNull();
  });
});
