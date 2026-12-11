/**
 * Phase 2 round 0: when this phone may not send, the 1:1 and group composers grey out and disable
 * the send button (no tap reaches SyncService) and explain why — for the software-key fallback
 * (also when it is reported after the room opened), the app gate (426) and, 1:1 only, a contact
 * whose identity changed / devices were re-keyed. Each test builds its own ids, services and
 * fake hardware source.
 */
import React from "react";
import { View } from "react-native";
import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";

import ChatRoomScreen from "@/app/ChatRoom";
import GroupRoomScreen from "@/app/GroupRoom";
import { markUpgradeRequired, resetAppGateForTests } from "@/lib/app-gate/app-gate";
import { COMPOSER_BLOCK_MESSAGES } from "@/lib/identity/composer-block";
import type { ContactTrustStatus } from "@/lib/identity/contact-trust-service";
import type { HardwareFailure } from "@/lib/identity/hardware-keys";
import { useReactionsStore } from "@/stores/reactions-store";
import { mockAppServices, mockContactTrust, randomId, renderWithServices, trustStatus } from "./helpers";

const expoRouter = jest.requireMock("expo-router") as { useLocalSearchParams: jest.Mock };

function fakeHardware(initial: HardwareFailure["code"][] = []) {
  const failures: HardwareFailure[] = [];
  const listeners = new Set<(f: HardwareFailure) => void>();
  const mk = (code: HardwareFailure["code"]) =>
    ({ code, operation: "audit", alias: randomId("alias"), backend: "software", message: "m", at: Date.now() }) as HardwareFailure;
  for (const c of initial) failures.push(mk(c));
  return {
    deleteAll: jest.fn(async () => undefined),
    recentFailures: () => failures,
    onHardwareFailure: (l: (f: HardwareFailure) => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    report(code: HardwareFailure["code"]) {
      const f = mk(code);
      failures.push(f);
      for (const l of listeners) l(f);
    },
  };
}

type Room = "chat" | "group";

function setup(room: Room, opts: { hardware?: ReturnType<typeof fakeHardware>; trust?: Partial<ContactTrustStatus> } = {}) {
  const roomId = randomId(room === "chat" ? "cid" : "gid");
  const peerUserId = randomId("peer");
  const draftText = `draft-${randomId("t")}`;
  const messageText = `hello-${randomId("m")}`;
  const peerDeviceId = randomId("dev");
  const hardware = opts.hardware ?? fakeHardware();
  const statuses = new Map<string, ContactTrustStatus>();
  statuses.set(peerUserId, trustStatus(peerUserId, opts.trust ?? {}));
  const syncService = {
    sendOutgoing: jest.fn(async () => undefined),
    sendOutgoingMedia: jest.fn(async () => undefined),
    sendGroupOutgoing: jest.fn(async () => undefined),
    sendGroupOutgoingMedia: jest.fn(async () => undefined),
    sendReaction: jest.fn(),
    getGroupReceiptAggregate: jest.fn(async () => null),
    markGroupMessagesRead: jest.fn(async () => undefined),
    setReactionAppliedHandler: jest.fn(),
    retryIdentityQuarantine: jest.fn(),
  };
  const services = mockAppServices({
    draftStore: {
      get: jest.fn(async (id: string) => (id === roomId ? draftText : "")),
      set: jest.fn(async () => undefined),
      clear: jest.fn(async () => undefined),
    } as never,
    messageStore: {
      listByConversation: jest.fn(async () => [
        {
          id: randomId("msg"),
          clientId: randomId("c"),
          conversationId: roomId,
          direction: "incoming",
          kind: "text",
          plaintext: messageText,
          status: "delivered",
          senderDeviceId: peerDeviceId,
          senderUserId: peerUserId,
          serverEnvelopeId: randomId("env"),
          createdAt: Date.now(),
        },
      ]),
    } as never,
    reactionStore: {
      listForConversation: jest.fn(async () => new Map()),
      userHasReaction: jest.fn(async () => false),
      apply: jest.fn(async (_mid: string, emoji: string, uid: string) => [{ emoji, users: [uid], count: 1 }]),
    } as never,
    conversationStore: {
      getById: jest.fn(async () => ({ id: roomId, peerUserId, peerDeviceId, peerUsername: "peer" })),
    } as never,
    attachmentStore: { get: jest.fn(async () => null) } as never,
    syncService: syncService as never,
    signalService: {
      getIdentityTrust: jest.fn(async () => ({ keyChanged: false })),
      acceptNewIdentityKey: jest.fn(),
      getSafetyNumber: jest.fn(async () => "12345678901234567890"),
    } as never,
    identityStore: { getLocalIdentity: jest.fn(async () => ({ userId: randomId("u"), deviceId: randomId("d") })) } as never,
    groupStore: {
      getGroup: jest.fn(async () => ({ id: roomId })),
      touchPreview: jest.fn(),
      listMembers: jest.fn(async () => [{ userId: peerUserId, role: "member", active: true }]),
    } as never,
    hardwareKeys: hardware as never,
    contactTrust: mockContactTrust(statuses) as never,
  });
  expoRouter.useLocalSearchParams.mockReturnValue({ id: roomId, name: "Room", ...(room === "chat" ? { peerUserId } : {}) });
  renderWithServices(room === "chat" ? <ChatRoomScreen /> : <GroupRoomScreen />, services);
  const inputId = room === "chat" ? "chat-composer-input" : "group-composer-input";
  const sendId = room === "chat" ? "chat-composer-send" : "group-composer-send-button";
  const sent = () => (room === "chat" ? syncService.sendOutgoing : syncService.sendGroupOutgoing);
  return { hardware, draftText, messageText, inputId, sendId, sent, syncService };
}

async function draftLoaded(s: ReturnType<typeof setup>) {
  await waitFor(() => expect(screen.getByTestId(s.inputId).props.value).toBe(s.draftText));
}

beforeEach(() => {
  resetAppGateForTests();
  useReactionsStore.setState({ byConversation: {} });
  // Long-press measures the bubble to anchor the reaction picker.
  jest.spyOn(View.prototype, "measureInWindow").mockImplementation(function (this: View, cb: (x: number, y: number, w: number, h: number) => void) {
    cb(12, 80, 160, 40);
  });
});
afterEach(() => resetAppGateForTests());

describe.each<Room>(["chat", "group"])("%s room composer when sending is blocked", (room) => {
  it("software-key fallback: send button greyed out + disabled, banner explains, taps send nothing", async () => {
    const s = setup(room, { hardware: fakeHardware(["SOFTWARE_FALLBACK"]) });
    await draftLoaded(s);
    const btn = screen.getByTestId(s.sendId);
    expect(btn.props.accessibilityState).toMatchObject({ disabled: true });
    // GC-15: the attachment button is blocked too (nothing can be picked or sent).
    const attach = screen.getByTestId(room === "chat" ? "chat-composer-attach" : "group-composer-attach");
    expect(attach.props.accessibilityState).toMatchObject({ disabled: true });
    fireEvent.press(attach);
    expect(screen.queryByTestId(room === "chat" ? "chat-attach-gallery" : "group-attach-gallery")).toBeNull();
    expect(btn.props.accessibilityHint).toBe(COMPOSER_BLOCK_MESSAGES.software_fallback);
    expect(screen.getByTestId("send-blocked-banner")).toBeTruthy();
    fireEvent.press(btn);
    await act(async () => undefined);
    expect(s.sent()).not.toHaveBeenCalled();
  });

  it("fallback reported after the room opened disables the button live", async () => {
    const s = setup(room);
    await draftLoaded(s);
    expect(screen.getByTestId(s.sendId).props.accessibilityState).toMatchObject({ disabled: false });
    act(() => s.hardware.report("SOFTWARE_FALLBACK"));
    await waitFor(() => expect(screen.getByTestId(s.sendId).props.accessibilityState).toMatchObject({ disabled: true }));
  });

  it("reactions are refused too: the picker closes and nothing is sent", async () => {
    const s = setup(room, { hardware: fakeHardware(["SOFTWARE_FALLBACK"]) });
    await waitFor(() => expect(screen.getByText(s.messageText)).toBeTruthy());
    fireEvent(screen.getByText(s.messageText), "onLongPress");
    await waitFor(() => expect(screen.getByText("👍")).toBeTruthy());
    fireEvent.press(screen.getByText("👍"));
    await act(async () => undefined);
    expect(s.syncService.sendReaction).not.toHaveBeenCalled();
    expect(screen.queryByText("👍")).toBeNull();
  });

  it("other hardware problems do not block; the send goes through", async () => {
    const s = setup(room, { hardware: fakeHardware(["KEY_INVALIDATED"]) });
    await draftLoaded(s);
    expect(screen.queryByTestId("send-blocked-banner")).toBeNull();
    fireEvent.press(screen.getByTestId(s.sendId));
    await waitFor(() => expect(s.sent()).toHaveBeenCalledTimes(1));
  });

  it("app gate (426 mid-session) disables the button", async () => {
    const s = setup(room);
    await draftLoaded(s);
    act(() => markUpgradeRequired(JSON.stringify({ error: "UPGRADE_REQUIRED", minVersion: `${10 + Math.floor(Math.random() * 80)}.0.0` })));
    await waitFor(() => expect(screen.getByTestId(s.sendId).props.accessibilityState).toMatchObject({ disabled: true }));
    expect(screen.getByTestId(s.sendId).props.accessibilityHint).toBe(COMPOSER_BLOCK_MESSAGES.upgrade_required);
  });
});

describe("contact identity blocks (1:1 only — group parity: a changed member is skipped, not blocking)", () => {
  it.each(["identity_changed", "mik_changed"] as const)("1:1: %s disables send", async (reason) => {
    const s = setup("chat", { trust: reason === "mik_changed" ? { mikChanged: true, sendBlocked: "mik_changed" } : { sendBlocked: reason } });
    await draftLoaded(s);
    await waitFor(() => expect(screen.getByTestId(s.sendId).props.accessibilityState).toMatchObject({ disabled: true }));
    expect(screen.getByTestId(s.sendId).props.accessibilityHint).toBe(COMPOSER_BLOCK_MESSAGES[reason]);
    fireEvent.press(screen.getByTestId(s.sendId));
    await act(async () => undefined);
    expect(s.sent()).not.toHaveBeenCalled();
  });

  it("1:1: a missing verified list does not grey out the composer", async () => {
    const s = setup("chat", { trust: { sendBlocked: "no_verified_list" } });
    await draftLoaded(s);
    expect(screen.getByTestId(s.sendId).props.accessibilityState).toMatchObject({ disabled: false });
  });
});
