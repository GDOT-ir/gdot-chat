import { GestureHandlerRootView } from "react-native-gesture-handler";
import React from "react";
import { StyleSheet, type ViewStyle } from "react-native";
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
} from "@testing-library/react-native";

import ChatRoomScreen from "@/app/ChatRoom";
import GroupRoomScreen from "@/app/GroupRoom";
import type { GroupReceipt } from "@/lib/db/group-receipt-store";
import { MemoryGroupReceiptStore } from "@/lib/db/group-receipt-store";
import type { LocalMessage } from "@/lib/db/types";
import { AppServicesProvider } from "@/lib/services/app-services-context";
import { useInputStore } from "@/stores/input-store";
import { useSettingsStore } from "@/stores/settings-store";
import {
  mockAppServices,
  mockContactTrust,
  randomId,
  renderWithServices,
  trustStatus,
} from "./helpers";

type HostNode = {
  type: string;
  props: Record<string, unknown> & { testID?: string; style?: unknown };
  children: (HostNode | string)[] | null;
  parent: HostNode | null;
};

const hidden = { includeHiddenElements: true };
const router = jest.requireMock("expo-router") as {
  useLocalSearchParams: jest.Mock;
};
const keyboard = (
  jest.requireMock("react-native-keyboard-controller") as {
    __keyboardTestState: {
      isVisible: boolean;
      height: number;
      progress?: number;
      rawHeight?: number;
    };
  }
).__keyboardTestState;
const insets = (
  jest.requireMock("react-native-safe-area-context") as {
    __safeAreaTestInsets: { top: number; bottom: number };
  }
).__safeAreaTestInsets;

const rooms = [
  { mode: "chat", Screen: ChatRoomScreen },
  { mode: "group", Screen: GroupRoomScreen },
] as const;
type Room = (typeof rooms)[number];

function flat(style: unknown): ViewStyle {
  return (StyleSheet.flatten(style as never) ?? {}) as ViewStyle;
}
function node(id: string): HostNode {
  return screen.getByTestId(id, hidden) as unknown as HostNode;
}
function queryNode(id: string): HostNode | null {
  return screen.queryByTestId(id, hidden) as unknown as HostNode | null;
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 60));
  });
}
function visible(element: HostNode | null): boolean {
  if (!element) return false;
  for (let c: HostNode | null = element; c; c = c.parent) {
    if (flat(c.props.style).opacity === 0) return false;
  }
  return true;
}
function descendants(root: HostNode): HostNode[] {
  const out: HostNode[] = [];
  for (const child of root.children ?? []) {
    if (typeof child !== "string") {
      out.push(child, ...descendants(child));
    }
  }
  return out;
}

function setKeyboard(height: number, progress: number) {
  keyboard.isVisible = progress > 0;
  keyboard.progress = progress;
  keyboard.rawHeight = height;
}

beforeEach(() => {
  delete keyboard.rawHeight;
  delete keyboard.progress;
  keyboard.isVisible = false;
  keyboard.height = 0;
  insets.bottom = 0;
  insets.top = 0;
  useSettingsStore.getState().resetTogglesToDefaults();
  useInputStore.setState({ recordMode: "voice", recordHintSeen: true });
});

afterEach(async () => {
  await cleanup();
  delete keyboard.rawHeight;
  delete keyboard.progress;
  keyboard.isVisible = false;
  keyboard.height = 0;
  insets.bottom = 0;
  insets.top = 0;
  useSettingsStore.getState().resetTogglesToDefaults();
});

function fixture(
  room: Room,
  options: {
    background?: boolean;
    invite?: "accepted" | "pending";
    delayInvite?: boolean;
  } = {},
) {
  const id = randomId(room.mode);
  const peerId = randomId("peer");
  const peerName = randomId("name");
  const domain = randomId("server").replace(/_/g, "-") + ".example.org";
  const delayed = () => {
    const d = deferred();
    if (!options.background) d.resolve();
    return d;
  };
  const gates = {
    trust: delayed(),
    federation: delayed(),
    timer: delayed(),
    consent: delayed(),
    receipts: delayed(),
  };
  const messagesGate = deferred();
  messagesGate.resolve();
  let localGate = messagesGate.promise;
  const invite = deferred();
  if (!options.delayInvite) invite.resolve();

  const make = (direction: "incoming" | "outgoing"): LocalMessage =>
    ({
      id: randomId("message"),
      clientId: randomId("client"),
      conversationId: id,
      direction,
      kind: "text",
      plaintext: randomId("text"),
      status: direction === "outgoing" ? "sent" : "delivered",
      senderDeviceId: randomId("device"),
      senderUserId: direction === "incoming" ? peerId : undefined,
      createdAt: Date.now() + Math.floor(Math.random() * 1000),
    }) as LocalMessage;
  const rows = [make("incoming"), make("outgoing"), make("outgoing")];

  const receipts = new MemoryGroupReceiptStore();
  const receipt: GroupReceipt = {
    groupId: id,
    clientMessageId: rows[1]!.clientId,
    fromUserId: peerId,
    fromDeviceId: randomId("device"),
    kind: "read",
    at: Date.now(),
  };
  void receipts.upsert(receipt);

  const trust = mockContactTrust();
  const status = trustStatus(peerId, {
    mikChanged: Boolean(options.background),
    verified: !options.background,
  });
  trust.status.mockImplementation(async () => {
    await gates.trust.promise;
    return status;
  });

  const timer = jest.fn(async () => {
    await gates.timer.promise;
    return { ttlSec: 86400, rev: 1, dev: randomId("dev"), updatedAt: Date.now() };
  });
  const federation = jest.fn(async () => {
    await gates.federation.promise;
    return { ktWitnessQuorum: 0 };
  });
  const consent = jest.fn(async () => {
    await gates.consent.promise;
    return Boolean(options.background);
  });
  const identified = jest.fn(async () => {
    await gates.consent.promise;
    return Boolean(options.background);
  });
  const batch = jest.fn(async (groupId: string, ids: readonly string[]) => {
    await gates.receipts.promise;
    return receipts.aggregateMany(groupId, ids);
  });

  if (room.mode === "group" && options.background) {
    useSettingsStore.setState((state) => ({
      toggles: { ...state.toggles, "group-unverified-block": true },
    }));
  }

  const base = mockAppServices();
  const services = mockAppServices({
    messageStore: {
      listByConversation: jest.fn(async (conversationId: string) => {
        await localGate;
        return conversationId === id ? rows.map((m) => ({ ...m })) : [];
      }),
    } as never,
    conversationStore: {
      getById: jest.fn(async () => ({
        id,
        peerUserId: peerId,
        peerDeviceId: randomId("device"),
        peerUsername: peerName,
        peerServerDomain: domain,
      })),
      listAll: jest.fn(async () => []),
    } as never,
    groupStore: {
      getGroup: jest.fn(async () => {
        await invite.promise;
        return {
          id,
          title: peerName,
          homeServerDomain: domain,
          inviteState: options.invite ?? "accepted",
          invitedByUserId: options.invite === "pending" ? peerId : null,
        };
      }),
      touchPreview: jest.fn(async () => undefined),
      listMembers: jest.fn(async () => [
        {
          userId: peerId,
          username: peerName,
          role: "member",
          leftAt: null,
          reviewState: "pending",
          serverDomain: domain,
        },
      ]),
    } as never,
    contactTrust: trust as never,
    federatedTrustStore: { get: federation } as never,
    disappearing: {
      getTimer: timer,
      canChangeTimer: jest.fn(async () => true),
      onChange: jest.fn(() => () => undefined),
      markDisplayed: jest.fn(async () => undefined),
    } as never,
    syncService: {
      ...base.syncService,
      sendOutgoing: jest.fn(async () => undefined),
      sendGroupOutgoing: jest.fn(async () => undefined),
      needsFirstContactConsent: consent,
      needsIdentifiedDeliveryOptIn: identified,
      getGroupReceiptAggregates: batch,
      getGroupReceiptAggregate: jest.fn(),
      markGroupMessagesRead: jest.fn(async () => undefined),
      sendDirectReadReceipts: jest.fn(async () => true),
    } as never,
  });

  router.useLocalSearchParams.mockReturnValue({ id, name: peerName });
  const Screen = room.Screen;
  return {
    id,
    rows,
    gates,
    invite,
    services,
    timer,
    federation,
    consent,
    identified,
    batch,
    trust,
    holdMessages() {
      const d = deferred();
      localGate = d.promise;
      return d;
    },
    releaseAll() {
      for (const g of Object.values(gates)) g.resolve();
      invite.resolve();
    },
    async render() {
      const view = await renderWithServices(<Screen />, services);
      return {
        async rerender() {
          await view.rerender(
            <GestureHandlerRootView style={{ flex: 1 }}>
              <AppServicesProvider value={services}>
                <Screen />
              </AppServicesProvider>
            </GestureHandlerRootView>,
          );
        },
      };
    },
  };
}

function messageNode(text: string): HostNode | null {
  return screen.queryByText(text, hidden) as unknown as HostNode | null;
}

describe.each(rooms)("$mode room opens with local messages first", (room) => {
  const prefix = room.mode;
  const input = prefix + "-composer-input";
  const send = prefix === "chat" ? "chat-composer-send" : "group-composer-send-button";

  it("shows incoming and outgoing messages while trust, federation, timer and consent are pending", async () => {
    const f = fixture(room, { background: true });
    try {
      await f.render();
      await waitFor(() => {
        for (const m of f.rows) {
          expect(visible(messageNode(m.plaintext!))).toBe(true);
        }
      });
      await settle();
      expect(f.timer).toHaveBeenCalled();
      expect(f.federation).toHaveBeenCalled();
      expect(f.trust.status).toHaveBeenCalled();
      if (prefix === "chat") {
        expect(f.consent).toHaveBeenCalled();
        expect(f.identified).toHaveBeenCalled();
      } else {
        expect(f.batch).toHaveBeenCalledTimes(1);
        expect(f.batch).toHaveBeenCalledWith(
          f.id,
          f.rows.filter((m) => m.direction === "outgoing").map((m) => m.clientId),
        );
        expect(f.services.syncService.getGroupReceiptAggregate).not.toHaveBeenCalled();
      }
      expect(node(prefix + "-timer-chip").props.accessibilityLabel).toBe(
        "Disappearing messages: off",
      );
      for (const m of f.rows) {
        expect(visible(messageNode(m.plaintext!))).toBe(true);
      }

      await act(async () => {
        f.releaseAll();
      });
      await waitFor(() => {
        expect(node(prefix + "-timer-chip").props.accessibilityLabel).toContain(
          "Disappearing messages: 1 day",
        );
      });

      // Background checks still enforce sending restrictions once they finish.
      await fireEvent.changeText(screen.getByTestId(input), randomId("draft"));
      if (prefix === "chat") {
        await waitFor(() =>
          expect(queryNode("first-contact-consent-banner")).toBeTruthy(),
        );
      }
      await waitFor(() => {
        expect(screen.getByTestId(send, hidden).props.accessibilityState).toEqual(
          expect.objectContaining({ disabled: true }),
        );
      });
      await fireEvent.press(screen.getByTestId(send, hidden));
      await settle();
      expect(f.services.syncService.sendOutgoing).not.toHaveBeenCalled();
      expect(f.services.syncService.sendGroupOutgoing).not.toHaveBeenCalled();
    } finally {
      f.releaseAll();
    }
  });

  it("does not show messages before the local message page is loaded", async () => {
    const f = fixture(room);
    const local = f.holdMessages();
    try {
      await f.render();
      await settle();
      for (const m of f.rows) {
        expect(visible(messageNode(m.plaintext!))).toBe(false);
      }
      await act(async () => local.resolve());
      await waitFor(() =>
        expect(visible(messageNode(f.rows[0]!.plaintext!))).toBe(true),
      );
    } finally {
      local.resolve();
      f.releaseAll();
    }
  });

  it("passes empty-area taps through composer action wrappers and keeps controls interactive", async () => {
    useInputStore.setState({ recordMode: "voice", recordHintSeen: false });
    const f = fixture(room);
    await f.render();
    const field = await screen.findByTestId(input);
    await settle();

    const actionId =
      prefix === "chat" ? "chat-composer-actions" : "group-composer-actions";
    const assertPassthrough = () => {
      const area = node(actionId);
      expect(area.props.pointerEvents).toBe("box-none");
      expect(flat(area.props.style).position).toBe("absolute");
      for (const wrapper of ["group-voice-controls", "group-composer-send"]) {
        const w = queryNode(wrapper);
        if (prefix === "group" && w) {
          expect(w.props.pointerEvents).toBe("box-none");
        }
      }
      return area;
    };

    const area = assertPassthrough();
    const hint = node(prefix === "chat" ? "chat-record-hint" : prefix + "-record-hint");
    expect(descendants(area)).toContain(hint);
    expect(hint.props.pointerEvents).not.toBe("none");
    await fireEvent.press(screen.getByTestId(hint.props.testID!, hidden));
    await waitFor(() =>
      expect(queryNode(hint.props.testID!)).toBeNull(),
    );
    expect(useInputStore.getState().recordHintSeen).toBe(true);

    const record = node("composer-record-voice");
    expect(descendants(assertPassthrough())).toContain(record);
    if (prefix === "group") {
      expect(node("group-voice-controls").props.pointerEvents).toBe("box-none");
    }
    for (let c: HostNode | null = record; c; c = c.parent) {
      expect(["none", "box-only"]).not.toContain(c.props.pointerEvents);
      if (c === node(actionId)) break;
    }
    const panTarget = record.parent?.parent;
    expect(panTarget?.props.onStartShouldSetResponder).toEqual(
      expect.any(Function),
    );
    await fireEvent(screen.getByTestId("composer-record-voice", hidden), "accessibilityAction", {
      nativeEvent: { actionName: "activate" },
    });
    await waitFor(() =>
      expect(screen.getByTestId("composer-record-video", hidden)).toBeTruthy(),
    );

    await fireEvent(field, "focus");
    const neon = await screen.findByTestId("composer-neon-overlay", hidden);
    expect(neon.props.pointerEvents).toBe("none");
    expect(
      (StyleSheet.flatten(neon.props.style) as ViewStyle & { pointerEvents?: string })
        .pointerEvents,
    ).toBe("none");

    const draft = randomId("draft");
    await fireEvent.changeText(screen.getByTestId(input), draft);
    const button = await screen.findByTestId(send, hidden);
    assertPassthrough();
    expect(descendants(node(actionId))).toContain(node(send));
    if (prefix === "group") {
      expect(node("group-composer-send").props.pointerEvents).toBe("box-none");
    }
    await waitFor(() =>
      expect(screen.getByTestId(send, hidden).props.accessibilityState).toEqual(
        expect.objectContaining({ disabled: false }),
      ),
    );
    await fireEvent.press(button);
    await waitFor(() => {
      const called =
        prefix === "chat"
          ? f.services.syncService.sendOutgoing
          : f.services.syncService.sendGroupOutgoing;
      expect(called).toHaveBeenCalledTimes(1);
    });
  });

  const keyboardCases = [0, 24, 48].flatMap((bottom) => [
    { bottom, name: "closed", height: 0, progress: 0 },
    { bottom, name: "hardware keyboard", height: 0, progress: 1 },
    { bottom, name: "positive height", height: 18, progress: 1 },
    { bottom, name: "short keyboard", height: -Math.max(1, bottom / 2), progress: 1 },
    { bottom, name: "keyboard equal to inset", height: -bottom, progress: 1 },
    { bottom, name: "full keyboard", height: -320, progress: 1 },
    { bottom, name: "animating keyboard", height: -80, progress: 0.25 },
  ]);

  it.each(keyboardCases)(
    "keyboard layout: inset $bottom dp, $name",
    async ({ bottom, height, progress }) => {
      insets.bottom = bottom;
      setKeyboard(height, progress);
      const f = fixture(room);
      const view = await f.render();
      await screen.findByTestId(input);
      await settle();

      const assertLayout = (h: number) => {
        const lift = Math.max(0, -h);
        const outer = Number(flat(node(prefix + "-keyboard-avoid").props.style).paddingBottom ?? 0);
        const inner = Number(flat(node(prefix + "-composer-bar").props.style).paddingBottom ?? 0);
        expect(outer).toBe(lift);
        expect(inner).toBe(10 + Math.max(0, bottom - lift));
        expect(outer + inner - 10).toBe(Math.max(bottom, lift));
        const keyboardNode = node(prefix + "-keyboard-avoid");
        expect(keyboardNode.props.automaticOffset).toBeUndefined();
        expect(keyboardNode.props.behavior).toBeUndefined();
      };
      assertLayout(height);

      await fireEvent(screen.getByTestId(input), "focus");
      await view.rerender();
      assertLayout(height);

      setKeyboard(-340, 1);
      await view.rerender();
      assertLayout(-340);

      setKeyboard(0, 0);
      await view.rerender();
      assertLayout(0);
    },
  );
});

describe("group invite privacy while opening", () => {
  it.each(["accepted", "pending"] as const)(
    "conceals messages until the %s invite state resolves",
    async (inviteState) => {
      const f = fixture(rooms[1], {
        background: true,
        invite: inviteState,
        delayInvite: true,
      });
      try {
        await f.render();
        await settle();
        const list = queryNode("group-message-list");
        expect(list).toBeTruthy();
        expect(visible(list)).toBe(false);
        for (const m of f.rows) {
          expect(visible(messageNode(m.plaintext!))).toBe(false);
        }
        // Longer than the former one-second reveal timeout: privacy never times out.
        await act(async () => {
          await new Promise((r) => setTimeout(r, 1050));
        });
        expect(visible(node("group-message-list"))).toBe(false);
        expect(queryNode("group-composer-input")).toBeNull();

        await act(async () => {
          f.gates.trust.resolve();
          f.invite.resolve();
        });
        await waitFor(() => {
          if (inviteState === "pending") {
            expect(queryNode("group-invite-banner")).toBeTruthy();
          } else {
            expect(visible(messageNode(f.rows[0]!.plaintext!))).toBe(true);
          }
        });
        if (inviteState === "pending") {
          expect(queryNode("group-composer-input")).toBeNull();
        }
      } finally {
        f.releaseAll();
      }
    },
  );

  it.each([0, 24, 48])("lifts a pending invite's bottom bar with %s dp inset", async (bottom) => {
    insets.bottom = bottom;
    const f = fixture(rooms[1], { invite: "pending" });
    setKeyboard(0, 1);
    const view = await f.render();
    await waitFor(() => expect(queryNode("group-invite-bottom-bar")).toBeTruthy());
    for (const height of [0, -12, -300, 0]) {
      setKeyboard(height, 1);
      await view.rerender();
      const lift = Math.max(0, -height);
      expect(flat(node("group-keyboard-avoid").props.style).paddingBottom ?? 0).toBe(lift);
      expect(flat(node("group-invite-bottom-bar").props.style).paddingBottom ?? 0).toBe(
        Math.max(0, bottom - lift),
      );
    }
  });
});

