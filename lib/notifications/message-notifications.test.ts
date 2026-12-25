import { describe, expect, it, vi } from "vitest";

import {
  MemoryNotificationRouteStore,
  NOTIFICATION_TOKEN_REGEX,
} from "@/lib/db/notification-route-store";
import { postRoutedLocalNotification } from "@/lib/notifications/local-notification";
import {
  GENERIC_MESSAGE_NOTIFICATION_BODY,
  GENERIC_MESSAGE_NOTIFICATION_TITLE,
  MessageNotificationCoordinator,
} from "@/lib/notifications/message-notifications";

const CONV_ID = "11111111-2222-3333-4444-555555555555";
const CONV_ID_2 = "22222222-3333-4444-5555-666666666666";
const GROUP_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

function makeCoordinator(opts?: {
  unlocked?: boolean;
  dbOpen?: boolean;
  enabled?: boolean;
  hasPermission?: () => Promise<boolean>;
}) {
  const routeStore = new MemoryNotificationRouteStore();
  const showCoalescedLocalNotification = vi.fn().mockResolvedValue(true);
  const showLocalNotification = vi.fn().mockResolvedValue(true);
  const cancelLocalNotification = vi.fn().mockResolvedValue(true);
  const cancelGenericPendingNotification = vi.fn().mockResolvedValue(true);

  const state = {
    unlocked: opts?.unlocked ?? true,
    dbOpen: opts?.dbOpen ?? true,
    enabled: opts?.enabled ?? true,
  };

  const coordinator = new MessageNotificationCoordinator({
    isDbOpen: () => state.dbOpen,
    isUnlocked: () => state.unlocked,
    isNotificationsEnabled: () => state.enabled,
    routeStore,
    hasPermission: opts?.hasPermission,
    native: {
      showCoalescedLocalNotification,
      showLocalNotification,
      cancelLocalNotification,
      cancelGenericPendingNotification,
    },
  });
  coordinator.setAppInForeground(false);

  return {
    coordinator,
    routeStore,
    state,
    showCoalescedLocalNotification,
    showLocalNotification,
    cancelLocalNotification,
    cancelGenericPendingNotification,
  };
}

describe("MessageNotificationCoordinator (FEAT-26 follow-up)", () => {
  it("posts a generic coalesced routed notification for a 1:1 message with opaque alias and SQLCipher token", async () => {
    const h = makeCoordinator();
    const res = await h.coordinator.notifyIncomingMessage({ kind: "conversation", id: CONV_ID });

    expect(res).toEqual({ shown: true, tokenized: true });
    expect(h.showCoalescedLocalNotification).toHaveBeenCalledTimes(1);
    const [title, body, tag, token, replaceGeneric] = h.showCoalescedLocalNotification.mock.calls[0]!;
    expect(title).toBe(GENERIC_MESSAGE_NOTIFICATION_TITLE);
    expect(body).toBe(GENERIC_MESSAGE_NOTIFICATION_BODY);
    expect(title).not.toContain(CONV_ID);
    expect(body).not.toContain(CONV_ID);
    expect(tag).not.toContain(CONV_ID);
    expect(tag).toMatch(NOTIFICATION_TOKEN_REGEX);
    expect(token).toMatch(NOTIFICATION_TOKEN_REGEX);
    expect(replaceGeneric).toBe(true);
    expect(await h.routeStore.consume(token)).toEqual({ kind: "conversation", id: CONV_ID });
  });

  it("maintains full parity for group messages", async () => {
    const h = makeCoordinator();
    const res = await h.coordinator.notifyIncomingMessage({ kind: "group", id: GROUP_ID });

    expect(res).toEqual({ shown: true, tokenized: true });
    const [title, body, tag, token, replaceGeneric] = h.showCoalescedLocalNotification.mock.calls[0]!;
    expect(title).toBe(GENERIC_MESSAGE_NOTIFICATION_TITLE);
    expect(body).toBe(GENERIC_MESSAGE_NOTIFICATION_BODY);
    expect(tag).not.toContain(GROUP_ID);
    expect(replaceGeneric).toBe(true);
    expect(await h.routeStore.consume(token)).toEqual({ kind: "group", id: GROUP_ID });
  });

  it("coalesces multiple messages in the same conversation and separates distinct conversations", async () => {
    const h = makeCoordinator();
    await h.coordinator.notifyIncomingMessage({ kind: "conversation", id: CONV_ID });
    await h.coordinator.notifyIncomingMessage({ kind: "conversation", id: CONV_ID });
    await h.coordinator.notifyIncomingMessage({ kind: "conversation", id: CONV_ID_2 });

    expect(h.showCoalescedLocalNotification).toHaveBeenCalledTimes(3);
    const tag1 = h.showCoalescedLocalNotification.mock.calls[0]![2];
    const tag2 = h.showCoalescedLocalNotification.mock.calls[1]![2];
    const tag3 = h.showCoalescedLocalNotification.mock.calls[2]![2];
    expect(tag1).toBe(tag2);
    expect(tag3).not.toBe(tag1);
  });

  it("suppresses notification and clears stale generic alert when that conversation is open in foreground", async () => {
    const h = makeCoordinator();
    h.coordinator.setAppInForeground(true);
    const cleanup = h.coordinator.setActiveConversation({ kind: "conversation", id: CONV_ID });

    const activeRes = await h.coordinator.notifyIncomingMessage({ kind: "conversation", id: CONV_ID });
    expect(activeRes).toEqual({ shown: false, tokenized: false, suppressedReason: "active_conversation" });
    expect(h.showCoalescedLocalNotification).not.toHaveBeenCalled();
    expect(h.cancelGenericPendingNotification).toHaveBeenCalledTimes(1);

    // Different conversation still notifies while foregrounded.
    const otherRes = await h.coordinator.notifyIncomingMessage({ kind: "conversation", id: CONV_ID_2 });
    expect(otherRes).toEqual({ shown: true, tokenized: true });

    // Backgrounding with same conversation active still notifies.
    h.coordinator.setAppInForeground(false);
    const bgRes = await h.coordinator.notifyIncomingMessage({ kind: "conversation", id: CONV_ID });
    expect(bgRes).toEqual({ shown: true, tokenized: true });
    cleanup();
  });

  it("respects notifications toggle and explicit permission denial", async () => {
    const h = makeCoordinator({ enabled: false });
    expect(await h.coordinator.notifyIncomingMessage({ kind: "conversation", id: CONV_ID })).toEqual({
      shown: false,
      tokenized: false,
      suppressedReason: "disabled",
    });
    expect(h.showCoalescedLocalNotification).not.toHaveBeenCalled();

    const denied = makeCoordinator({ hasPermission: async () => false });
    expect(await denied.coordinator.notifyIncomingMessage({ kind: "group", id: GROUP_ID })).toEqual({
      shown: false,
      tokenized: false,
      suppressedReason: "permission_denied",
    });
    expect(denied.showCoalescedLocalNotification).not.toHaveBeenCalled();
  });

  it("falls back to untokenized generic notification when DB is locked or closed", async () => {
    const locked = makeCoordinator({ unlocked: false });
    expect(await locked.coordinator.notifyIncomingMessage({ kind: "conversation", id: CONV_ID })).toEqual({
      shown: true,
      tokenized: false,
    });
    expect(locked.showCoalescedLocalNotification.mock.calls[0]![3]).toBeNull();
    expect(locked.routeStore.size()).toBe(0);

    const closed = makeCoordinator({ dbOpen: false });
    expect(await closed.coordinator.notifyIncomingMessage({ kind: "group", id: GROUP_ID })).toEqual({
      shown: true,
      tokenized: false,
    });
    expect(closed.showCoalescedLocalNotification.mock.calls[0]![3]).toBeNull();
    expect(closed.routeStore.size()).toBe(0);
  });

  it("clears the conversation notification on open and on mark-read, and resets aliases on sign-out", async () => {
    const h = makeCoordinator();
    await h.coordinator.notifyIncomingMessage({ kind: "conversation", id: CONV_ID });
    const alias = h.showCoalescedLocalNotification.mock.calls[0]![2] as string;

    await h.coordinator.clearForConversation(CONV_ID);
    expect(h.cancelLocalNotification).toHaveBeenCalledWith(alias);

    h.cancelLocalNotification.mockClear();
    h.coordinator.setActiveConversation({ kind: "conversation", id: CONV_ID });
    await vi.waitFor(() => {
      expect(h.cancelLocalNotification).toHaveBeenCalledWith(alias);
    });

    h.coordinator.reset();
    await h.coordinator.notifyIncomingMessage({ kind: "conversation", id: CONV_ID });
    const newAlias = h.showCoalescedLocalNotification.mock.calls[1]![2] as string;
    expect(newAlias).not.toBe(alias);
  });

  it("postRoutedLocalNotification falls back to showLocalNotification if coalesced method is absent", async () => {
    const store = new MemoryNotificationRouteStore();
    const showLocalNotification = vi.fn().mockResolvedValue(true);
    const res = await postRoutedLocalNotification({
      title: GENERIC_MESSAGE_NOTIFICATION_TITLE,
      body: GENERIC_MESSAGE_NOTIFICATION_BODY,
      route: { kind: "conversation", id: CONV_ID },
      tag: "OpaqueAlias0123456789a",
      replaceGenericPending: true,
      isDbOpen: () => true,
      isUnlocked: () => true,
      routeStore: store,
      native: { showLocalNotification },
    });
    expect(res).toEqual({ shown: true, tokenized: true });
    expect(showLocalNotification).toHaveBeenCalledTimes(1);
  });
});
