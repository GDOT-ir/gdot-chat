import { beforeEach, describe, expect, it, vi } from "vitest";

import { redirectSystemPath } from "@/app/+native-intent";
import { MemoryNotificationRouteStore } from "@/lib/db/notification-route-store";
import {
  MAX_DEEP_LINK_LENGTH,
  SafeRouteGate,
  resolveExternalDeepLink,
  resolveNotificationTarget,
  safeRouteGate,
} from "@/lib/navigation/safe-route-gate";
import { appLockStore } from "@/lib/session/app-lock-store";

const CONV_ID = "11111111-2222-3333-4444-555555555555";
const GROUP_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

describe("resolveExternalDeepLink (FEAT-28)", () => {
  it("allows only external-safe routes and validates doc parameter", () => {
    expect(resolveExternalDeepLink("gdotchat://")).toMatchObject({
      allowed: true,
      pathString: "/(tabs)/chats",
    });
    expect(resolveExternalDeepLink("gdotchat:///chats?extra=dropme")).toMatchObject({
      allowed: true,
      pathString: "/(tabs)/chats",
    });
    expect(resolveExternalDeepLink("gdotchat://about")).toMatchObject({
      allowed: true,
      pathString: "/about",
    });
    expect(resolveExternalDeepLink("gdotchat://about?doc=privacy&utm=secret")).toMatchObject({
      allowed: true,
      pathString: "/about?doc=privacy",
      href: { pathname: "/about", params: { doc: "privacy" } },
    });
    expect(resolveExternalDeepLink("gdotchat://about?doc=terms")).toMatchObject({
      allowed: true,
      pathString: "/about?doc=terms",
    });
    expect(resolveExternalDeepLink("gdotchat://about?doc=licenses")).toMatchObject({
      allowed: true,
      pathString: "/about?doc=licenses",
    });
  });

  it("blocks every sensitive and notification-only route without leaking params in warnings", () => {
    const blocked = [
      "gdotchat://devices",
      "gdotchat://device-policy",
      "gdotchat://link-approve?payload=SUPER_SECRET_LINK",
      "gdotchat://backup-restore?fresh=1",
      "gdotchat://duress-pin",
      "gdotchat://change-pin",
      "gdotchat://enable-biometrics?next=%2Fdevices",
      "gdotchat://server-add?url=https://evil.example",
      "gdotchat://server-detail?id=SECRET_SERVER_ID",
      "gdotchat://servers",
      "gdotchat://lock",
      "gdotchat://history-transfer?mode=send&device=ATTACKER_DEVICE",
      "gdotchat://setup-again",
      "gdotchat://(auth)/enter-recovery-code?next=/devices&mode=recover",
      `gdotchat://ChatRoom?id=${CONV_ID}&name=Spoofed`,
      `gdotchat://GroupRoom?id=${GROUP_ID}&name=Spoofed`,
      "gdotchat://message-requests",
      "gdotchat://safety-number?peerUserId=attacker-id",
      "gdotchat://group-membership-confirm?id=secret-group",
      "gdotchat://add-contact",
    ];

    for (const url of blocked) {
      const warnings: string[] = [];
      const res = resolveExternalDeepLink(url, { warn: (m) => warnings.push(m) });
      expect(res.allowed, url).toBe(false);
      expect(res.pathString).toBe("/(tabs)/chats");
      expect(warnings.length).toBe(1);
      expect(warnings[0]).not.toContain("SUPER_SECRET_LINK");
      expect(warnings[0]).not.toContain("ATTACKER_DEVICE");
      expect(warnings[0]).not.toContain("Spoofed");
      expect(warnings[0]).not.toContain("SECRET_SERVER_ID");
    }
  });

  it("rejects malformed URLs, unknown schemes, traversal, control chars, and invalid params", () => {
    const warnings: string[] = [];
    const warn = (m: string) => warnings.push(m);

    expect(resolveExternalDeepLink("gdotchat://about?doc=evil", { warn }).allowed).toBe(false);
    expect(resolveExternalDeepLink("javascript:alert(1)", { warn }).allowed).toBe(false);
    expect(resolveExternalDeepLink("https://evil.example/about", { warn }).allowed).toBe(false);
    expect(resolveExternalDeepLink("//evil.example/about", { warn }).allowed).toBe(false);
    expect(resolveExternalDeepLink("gdotchat://../devices", { warn }).allowed).toBe(false);
    expect(resolveExternalDeepLink("gdotchat://about%00privacy", { warn }).allowed).toBe(false);
    expect(resolveExternalDeepLink("gdotchat://" + "a".repeat(MAX_DEEP_LINK_LENGTH), { warn })).toMatchObject({
      allowed: false,
      reason: "too_long",
    });
  });

  it("validates notification target mapping strictly", () => {
    expect(resolveNotificationTarget({ kind: "conversation", id: CONV_ID })).toEqual({
      pathname: "/ChatRoom",
      params: { id: CONV_ID },
    });
    expect(resolveNotificationTarget({ kind: "group", id: GROUP_ID })).toEqual({
      pathname: "/GroupRoom",
      params: { id: GROUP_ID },
    });
    expect(resolveNotificationTarget({ kind: "devices" })).toEqual({ pathname: "/devices" });
    expect(resolveNotificationTarget({ kind: "link-approve" })).toEqual({ pathname: "/link-approve" });
    expect(resolveNotificationTarget({ kind: "conversation", id: "bad-id" })).toBeNull();
  });
});

describe("SafeRouteGate + redirectSystemPath", () => {
  beforeEach(() => {
    appLockStore.lock();
    safeRouteGate.clearPending();
  });

  it("queues notification taps while locked and drains only after unlock + DB open", async () => {
    const gate = new SafeRouteGate();
    const store = new MemoryNotificationRouteStore();
    const token = await store.create({ kind: "conversation", id: CONV_ID });
    const navigate = vi.fn();

    let unlocked = false;
    let dbOpen = false;
    expect(gate.enqueueNotificationToken(token)).toBe(true);

    // Locked: must not navigate and must not consume the token!
    expect(
      await gate.drainIfReady({
        isUnlocked: () => unlocked,
        isDbOpen: () => dbOpen,
        routeStore: store,
        navigate,
      }),
    ).toEqual({ status: "locked" });
    expect(navigate).not.toHaveBeenCalled();
    expect(store.size()).toBe(1);

    // Unlock + DB open: consumes token once and navigates to exact 1:1 chat.
    unlocked = true;
    dbOpen = true;
    const outcome = await gate.drainIfReady({
      isUnlocked: () => unlocked,
      isDbOpen: () => dbOpen,
      routeStore: store,
      navigate,
      conversationExists: async (id) => id === CONV_ID,
    });
    expect(outcome).toEqual({
      status: "navigated",
      href: { pathname: "/ChatRoom", params: { id: CONV_ID } },
      fallback: false,
    });
    expect(navigate).toHaveBeenCalledWith({ pathname: "/ChatRoom", params: { id: CONV_ID } });
    expect(store.size()).toBe(0);
  });

  it("falls back to chat list when target conversation/group is gone or token is unknown", async () => {
    const gate = new SafeRouteGate();
    const store = new MemoryNotificationRouteStore();
    const navigate = vi.fn();

    const dmToken = await store.create({ kind: "conversation", id: CONV_ID });
    gate.enqueueNotificationToken(dmToken);
    await gate.drainIfReady({
      isUnlocked: () => true,
      isDbOpen: () => true,
      routeStore: store,
      navigate,
      conversationExists: async () => false,
    });
    expect(navigate).toHaveBeenLastCalledWith({ pathname: "/(tabs)/chats" });

    const groupToken = await store.create({ kind: "group", id: GROUP_ID });
    gate.enqueueNotificationToken(groupToken);
    await gate.drainIfReady({
      isUnlocked: () => true,
      isDbOpen: () => true,
      routeStore: store,
      navigate,
      groupExists: async () => false,
    });
    expect(navigate).toHaveBeenLastCalledWith({ pathname: "/(tabs)/chats" });

    gate.enqueueNotificationToken("UnknownValidToken012345");
    await gate.drainIfReady({
      isUnlocked: () => true,
      isDbOpen: () => true,
      routeStore: store,
      navigate,
    });
    expect(navigate).toHaveBeenLastCalledWith({ pathname: "/(tabs)/chats" });
  });

  it("clears pending intents on sign-out / duress wipe", async () => {
    const gate = new SafeRouteGate();
    const store = new MemoryNotificationRouteStore();
    const token = await store.create({ kind: "devices" });
    const navigate = vi.fn();

    gate.enqueueNotificationToken(token);
    expect(gate.hasPending()).toBe(true);
    gate.clearPending();
    expect(gate.hasPending()).toBe(false);

    const out = await gate.drainIfReady({
      isUnlocked: () => true,
      isDbOpen: () => true,
      routeStore: store,
      navigate,
    });
    expect(out).toEqual({ status: "idle" });
    expect(navigate).not.toHaveBeenCalled();
  });

  it("redirectSystemPath blocks sensitive routes before Expo Router maps them", () => {
    expect(redirectSystemPath({ path: "gdotchat://devices", initial: true })).toBe("/");
    expect(safeRouteGate.hasPending()).toBe(false);

    expect(redirectSystemPath({ path: "gdotchat://about?doc=privacy", initial: true })).toBe("/");
    expect(safeRouteGate.hasPending()).toBe(true);

    safeRouteGate.clearPending();
    appLockStore.unlock();
    expect(redirectSystemPath({ path: "gdotchat://history-transfer?mode=send&device=abc", initial: false })).toBe(
      "/(tabs)/chats",
    );
    expect(redirectSystemPath({ path: "gdotchat://about?doc=terms", initial: false })).toBe(
      "/about?doc=terms",
    );
    appLockStore.lock();
  });
});
