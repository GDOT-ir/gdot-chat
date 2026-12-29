import React from "react";
import { act, renderHook, screen, waitFor } from "@testing-library/react-native";

import ChatsScreen from "@/app/(tabs)/chats";
import MessageRequestsScreen from "@/app/message-requests";
import { useGroupInvites } from "@/hooks/use-group-invites";
import { useMessageRequests } from "@/hooks/use-message-requests";
import { emitGroupInvitesChanged } from "@/lib/chat/group-invite-bus";
import { AppServicesProvider } from "@/lib/services/app-services-context";
import type { AppServices } from "@/lib/services/app-services";
import { createLiveRequestFixture } from "@/lib/test/live-message-requests-fixture";
import { MESSAGE_REQUEST_TTL_MS } from "@/lib/session/inbound/constants";

import { mockAppServices, renderWithServices } from "./helpers";

jest.mock("@/lib/crypto/random-id", () => ({
  randomUUID: () => jest.requireActual("node:crypto").randomUUID(),
}));

type Fixture = Awaited<ReturnType<typeof createLiveRequestFixture>>;

const router = (jest.requireMock("expo-router") as {
  useRouter: () => { push: jest.Mock; replace: jest.Mock; back: jest.Mock };
}).useRouter();

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function servicesFor(f: Fixture, overrides: {
  listMessageRequests?: () => ReturnType<Fixture["processor"]["listMessageRequests"]>;
  listGroups?: () => ReturnType<Fixture["groupStore"]["listGroups"]>;
} = {}): AppServices {
  const base = mockAppServices();
  const groupStore = Object.assign(Object.create(f.groupStore), {}) as Fixture["groupStore"];
  if (overrides.listGroups) groupStore.listGroups = overrides.listGroups;
  return {
    ...base,
    conversationStore: f.conversationStore as unknown as AppServices["conversationStore"],
    messageStore: f.messageStore as unknown as AppServices["messageStore"],
    groupStore: groupStore as unknown as AppServices["groupStore"],
    blockedSenderStore: f.blockedSenderStore as unknown as AppServices["blockedSenderStore"],
    syncService: {
      ...base.syncService,
      listMessageRequests: overrides.listMessageRequests ?? (() => f.processor.listMessageRequests()),
      onMessageRequestsChanged: f.subscribe,
      acceptMessageRequest: (id: string) => f.processor.acceptMessageRequest(id),
      acceptMessageRequestsFromSender: (ids: string[]) => f.processor.acceptMessageRequestsFromSender(ids),
    } as unknown as AppServices["syncService"],
  };
}

function wrapperFor(services: AppServices) {
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return <AppServicesProvider value={services}>{children}</AppServicesProvider>;
  };
}

describe.each([
  { name: "ChatsScreen", Screen: ChatsScreen },
  { name: "MessageRequestsScreen", Screen: MessageRequestsScreen },
])("$name live incoming requests", ({ name, Screen }) => {
  it("shows stranger requests, shared-group requests, and group invites without navigating or refocusing", async () => {
    const f = await createLiveRequestFixture({ withInitialGroups: false });
    const listRequests = jest.fn(() => f.processor.listMessageRequests());
    const listGroups = jest.fn(() => f.groupStore.listGroups());
    await renderWithServices(<Screen />, servicesFor(f, { listMessageRequests: listRequests, listGroups }));

    await waitFor(() => {
      expect(listRequests).toHaveBeenCalled();
      expect(listGroups).toHaveBeenCalled();
    });
    if (name === "MessageRequestsScreen") {
      await waitFor(() => expect(screen.getByText("No pending message requests.")).toBeTruthy());
    }
    for (const user of Object.values(f.users)) {
      expect(screen.queryAllByText(user.name)).toHaveLength(0);
    }
    expect(screen.queryAllByText(/Group invite request/)).toHaveLength(0);
    router.push.mockClear();
    router.replace.mockClear();
    router.back.mockClear();

    await act(async () => {
      await f.processor.processEnvelope(f.envelope("stranger"));
    });
    await waitFor(() => expect(screen.getByText(f.users.stranger.name)).toBeTruthy());
    expect(screen.queryAllByText(f.users.pending.name)).toHaveLength(0);

    let group = await f.groupStore.listGroups();
    await act(async () => {
      const created = await f.addGroup("pending", "pending");
      group = [created];
      emitGroupInvitesChanged();
    });
    await waitFor(() => {
      if (name === "ChatsScreen") {
        expect(screen.getByText(group[0]!.title!)).toBeTruthy();
      } else {
        expect(screen.getByTestId("group-invite-banner")).toBeTruthy();
      }
    });

    const shared = f.envelope("pending");
    await act(async () => {
      await f.processor.processEnvelope(shared);
    });
    await waitFor(() => expect(screen.getByText(f.users.pending.name)).toBeTruthy());

    await act(async () => {
      await f.addGroup("accepted", "accepted");
      await f.processor.processEnvelope(f.envelope("accepted", undefined, { sealed: true }));
    });
    await waitFor(() => expect(screen.getByText(f.users.accepted.name)).toBeTruthy());

    expect(await f.processor.listMessageRequests()).toHaveLength(3);
    expect(await f.conversationStore.getByPeer(f.users.pending.id)).toBeNull();

    await act(async () => {
      f.advance(MESSAGE_REQUEST_TTL_MS + 1);
      await f.processor.expireStaleMessageRequests();
    });
    await waitFor(() => {
      for (const user of Object.values(f.users)) {
        expect(screen.queryAllByText(user.name)).toHaveLength(0);
      }
    });

    expect(router.push).not.toHaveBeenCalled();
    expect(router.replace).not.toHaveBeenCalled();
    expect(router.back).not.toHaveBeenCalled();
  });
});

describe("stale refresh results", () => {
  it.each(["add", "remove"] as const)(
    "useMessageRequests keeps the newer result when an older read finishes last (%s)",
    async (change) => {
      const f = await createLiveRequestFixture();
      if (change === "remove") {
        await f.processor.processEnvelope(f.envelope("stranger"));
      }
      const queue: Promise<Awaited<ReturnType<Fixture["processor"]["listMessageRequests"]>>>[] = [];
      const initial = deferred<Awaited<ReturnType<Fixture["processor"]["listMessageRequests"]>>>();
      const initialNewer = deferred<Awaited<ReturnType<Fixture["processor"]["listMessageRequests"]>>>();
      const listMessageRequests = jest.fn(() => queue.shift() ?? f.processor.listMessageRequests());
      queue.push(initial.promise);
      const initialSnapshot = await f.processor.listMessageRequests();

      const { result, unmount } = await renderHook(() => useMessageRequests(), {
        wrapper: wrapperFor(servicesFor(f, { listMessageRequests })),
      });
      await waitFor(() => expect(listMessageRequests).toHaveBeenCalledTimes(1));

      // An older initial read must not finish loading while a newer read is still pending.
      let newerRefresh!: Promise<void>;
      queue.push(initialNewer.promise);
      await act(async () => {
        newerRefresh = result.current.refresh();
      });
      await act(async () => {
        initial.resolve(initialSnapshot);
      });
      expect(result.current.loading).toBe(true);
      await act(async () => {
        initialNewer.resolve(await f.processor.listMessageRequests());
        await newerRefresh;
      });
      expect(result.current.loading).toBe(false);
      expect(result.current.requests).toHaveLength(change === "remove" ? 1 : 0);

      const older = deferred<Awaited<ReturnType<Fixture["processor"]["listMessageRequests"]>>>();
      const olderSnapshot = await f.processor.listMessageRequests();
      queue.push(older.promise);
      let olderRefresh!: Promise<void>;
      await act(async () => {
        olderRefresh = result.current.refresh();
      });

      await act(async () => {
        if (change === "add") {
          await f.processor.processEnvelope(f.envelope("accepted"));
        } else {
          const pending = await f.processor.listMessageRequests();
          await f.processor.rejectMessageRequestsFromSender(pending.map((r) => r.id));
        }
      });
      await waitFor(() => {
        expect(result.current.requests.map((r) => r.senderUserId)).toEqual(
          change === "add" ? [f.users.accepted.id] : [],
        );
      });

      await act(async () => {
        older.resolve(olderSnapshot);
        await olderRefresh;
      });
      expect(result.current.requests.map((r) => r.senderUserId)).toEqual(
        change === "add" ? [f.users.accepted.id] : [],
      );
      expect(result.current.loading).toBe(false);
      await unmount();
    },
  );

  it.each(["add", "remove"] as const)(
    "useGroupInvites keeps the newer result when an older read finishes last (%s)",
    async (change) => {
      const f = await createLiveRequestFixture({ withInitialGroups: false });
      const existing =
        change === "remove" ? await f.addGroup("pending", "pending") : null;
      type Groups = Awaited<ReturnType<Fixture["groupStore"]["listGroups"]>>;
      const queue: Promise<Groups>[] = [];
      const initial = deferred<Groups>();
      const initialNewer = deferred<Groups>();
      const listGroups = jest.fn(() => queue.shift() ?? f.groupStore.listGroups());
      queue.push(initial.promise);
      const initialSnapshot = await f.groupStore.listGroups();

      const { result, unmount } = await renderHook(() => useGroupInvites(), {
        wrapper: wrapperFor(servicesFor(f, { listGroups })),
      });
      await waitFor(() => expect(listGroups).toHaveBeenCalledTimes(1));

      let newerRefresh!: Promise<void>;
      queue.push(initialNewer.promise);
      await act(async () => {
        newerRefresh = result.current.refresh();
      });
      await act(async () => {
        initial.resolve(initialSnapshot);
      });
      expect(result.current.loading).toBe(true);
      await act(async () => {
        initialNewer.resolve(await f.groupStore.listGroups());
        await newerRefresh;
      });
      expect(result.current.loading).toBe(false);
      expect(result.current.pendingGroups.map((g) => g.id)).toEqual(existing ? [existing.id] : []);

      const older = deferred<Groups>();
      const olderSnapshot = await f.groupStore.listGroups();
      queue.push(older.promise);
      let olderRefresh!: Promise<void>;
      await act(async () => {
        olderRefresh = result.current.refresh();
      });

      let expected: string[] = [];
      await act(async () => {
        if (change === "add") {
          const created = await f.addGroup("pending", "pending");
          expected = [created.id];
        } else {
          await f.groupStore.setGroupInviteState(existing!.id, "accepted");
        }
        emitGroupInvitesChanged();
      });
      await waitFor(() => expect(result.current.pendingGroups.map((g) => g.id)).toEqual(expected));

      await act(async () => {
        older.resolve(olderSnapshot);
        await olderRefresh;
      });
      expect(result.current.pendingGroups.map((g) => g.id)).toEqual(expected);
      expect(result.current.loading).toBe(false);
      await unmount();
    },
  );
});
