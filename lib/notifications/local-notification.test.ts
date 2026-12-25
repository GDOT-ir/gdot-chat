import { describe, expect, it, vi } from "vitest";

import {
  MemoryNotificationRouteStore,
  NOTIFICATION_TOKEN_REGEX,
} from "@/lib/db/notification-route-store";
import { postRoutedLocalNotification } from "@/lib/notifications/local-notification";

const CONV_ID = "11111111-2222-3333-4444-555555555555";

describe("postRoutedLocalNotification (FEAT-26)", () => {
  it("stores the route in SQLCipher and passes only an opaque token to native", async () => {
    const store = new MemoryNotificationRouteStore();
    const showLocalNotification = vi.fn().mockResolvedValue(true);

    const res = await postRoutedLocalNotification({
      title: "GDOT-chat",
      body: "New encrypted message",
      route: { kind: "conversation", id: CONV_ID },
      isDbOpen: () => true,
      isUnlocked: () => true,
      routeStore: store,
      native: { showLocalNotification },
    });

    expect(res).toEqual({ shown: true, tokenized: true });
    expect(showLocalNotification).toHaveBeenCalledTimes(1);
    const [title, body, token] = showLocalNotification.mock.calls[0]!;
    expect(title).toBe("GDOT-chat");
    expect(body).toBe("New encrypted message");
    expect(title).not.toContain(CONV_ID);
    expect(body).not.toContain(CONV_ID);
    expect(token).toMatch(NOTIFICATION_TOKEN_REGEX);
    expect(await store.consume(token)).toEqual({ kind: "conversation", id: CONV_ID });
  });

  it("posts generic notification with NO token when DB is locked or closed", async () => {
    const store = new MemoryNotificationRouteStore();
    const showLocalNotification = vi.fn().mockResolvedValue(true);

    const lockedRes = await postRoutedLocalNotification({
      title: "GDOT-chat",
      body: "New encrypted message",
      route: { kind: "conversation", id: CONV_ID },
      isDbOpen: () => true,
      isUnlocked: () => false,
      routeStore: store,
      native: { showLocalNotification },
    });
    expect(lockedRes).toEqual({ shown: true, tokenized: false });
    expect(showLocalNotification).toHaveBeenLastCalledWith("GDOT-chat", "New encrypted message", null);
    expect(store.size()).toBe(0);

    const closedRes = await postRoutedLocalNotification({
      title: "GDOT-chat",
      body: "New encrypted message",
      route: { kind: "group", id: CONV_ID },
      isDbOpen: () => false,
      isUnlocked: () => true,
      routeStore: store,
      native: { showLocalNotification },
    });
    expect(closedRes).toEqual({ shown: true, tokenized: false });
    expect(showLocalNotification).toHaveBeenLastCalledWith("GDOT-chat", "New encrypted message", null);
    expect(store.size()).toBe(0);
  });

  it("falls back to untokenized alert if route store write fails", async () => {
    const showLocalNotification = vi.fn().mockResolvedValue(true);
    const res = await postRoutedLocalNotification({
      title: "Device removal approval requested",
      body: "Open Devices to review.",
      route: { kind: "devices" },
      isDbOpen: () => true,
      isUnlocked: () => true,
      routeStore: { create: vi.fn().mockRejectedValue(new Error("db busy")) },
      native: { showLocalNotification },
    });

    expect(res).toEqual({ shown: true, tokenized: false });
    expect(showLocalNotification).toHaveBeenCalledWith(
      "Device removal approval requested",
      "Open Devices to review.",
      null,
    );
  });
});
