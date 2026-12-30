/**
 * Step 9 UI: the MIK safety-number screen (verify / unverify, strict mode, acknowledging device
 * changes, accepting a changed identity) and the identity banners in ChatRoom and GroupRoom.
 * Every test builds its own ids, statuses and alerts.
 */
import React from "react";
import { act, fireEvent, screen, userEvent, waitFor, within } from "@testing-library/react-native";

import ChatRoomScreen from "@/app/ChatRoom";
import GroupRoomScreen from "@/app/GroupRoom";
import SafetyNumberScreen from "@/app/safety-number";
import { identityBannerText } from "@/components/identity/identity-alert-banner";
import type { IdentityAlertStore } from "@/lib/identity/identity-alerts";
import type { PolicyHistoryEntry } from "@/lib/identity/policy-history";
import { DEFAULT_POLICY } from "@/lib/identity/types";
import { mockAppServices, mockContactTrust, mockDeviceLinkService, mockIdentityAlerts, randomId, renderWithServices, trustStatus } from "./helpers";

const expoRouter = jest.requireMock("expo-router") as {
  useLocalSearchParams: jest.Mock;
  useRouter: () => { back: jest.Mock; push: jest.Mock };
};

function digits() {
  return Array.from({ length: 60 }, () => Math.floor(Math.random() * 10)).join("");
}

function safetyServices(peerUserId: string, over: Parameters<typeof trustStatus>[1] = {}) {
  const contactTrust = mockContactTrust();
  contactTrust.statuses.set(peerUserId, trustStatus(peerUserId, { safetyNumber: digits(), ...over }));
  const identityAlerts = mockIdentityAlerts();
  const services = mockAppServices({ contactTrust: contactTrust as never, identityAlerts: identityAlerts as never });
  return { services, contactTrust, identityAlerts };
}

describe("SafetyNumberScreen (MIK)", () => {
  beforeEach(() => {
    expoRouter.useRouter().back.mockClear();
    expoRouter.useRouter().push.mockClear();
  });

  it("shows the 60-digit number in groups of five; Mark verified, then Remove verification", async () => {
    const peerUserId = randomId("peer");
    expoRouter.useLocalSearchParams.mockReturnValue({ peerUserId });
    const { services, contactTrust } = safetyServices(peerUserId);
    const sn = contactTrust.statuses.get(peerUserId)!.safetyNumber!;
    contactTrust.markVerified.mockImplementation(async () => {
      contactTrust.statuses.set(peerUserId, { ...contactTrust.statuses.get(peerUserId)!, verified: true });
    });
    const user = userEvent.setup();
    await renderWithServices(<SafetyNumberScreen />, services);

    await waitFor(() => expect(screen.getByTestId("safety-number-code").props.children).toBe(sn.match(/\d{5}/g)!.join(" ")));
    expect(screen.getByTestId("safety-verified-state").props.children).toBe("Not verified");
    await user.press(screen.getByTestId("safety-mark-verified"));
    await waitFor(() => expect(screen.getByTestId("safety-unverify")).toBeTruthy());
    expect(contactTrust.markVerified).toHaveBeenCalledWith(peerUserId);
    expect(screen.getByTestId("safety-verified-state").props.children).toMatch(/Verified/);
    await user.press(screen.getByTestId("safety-unverify"));
    await waitFor(() => expect(contactTrust.unverify).toHaveBeenCalledWith(peerUserId));
  });

  it("strict switch calls setStrict; withheld devices can be approved from the alert list", async () => {
    const peerUserId = randomId("peer");
    expoRouter.useLocalSearchParams.mockReturnValue({ peerUserId });
    const { services, contactTrust, identityAlerts } = safetyServices(peerUserId, { strict: true, deviceCount: 1, withheldCount: 1 });
    identityAlerts.raise({ kind: "contact_device_added", key: `${peerUserId}:2`, userId: peerUserId, version: 2, detail: "" });
    contactTrust.statuses.set(peerUserId, { ...contactTrust.statuses.get(peerUserId)!, unseenAlerts: identityAlerts.unseenFor(peerUserId) });
    const user = userEvent.setup();
    await renderWithServices(<SafetyNumberScreen />, services);

    await waitFor(() => expect(screen.getByTestId("safety-alerts")).toBeTruthy());
    expect(within(screen.getByTestId("safety-alerts")).getByText(/^• New device$/)).toBeTruthy();
    expect(screen.getByTestId("safety-device-count").props.children.join("")).toMatch(/1 device gets your messages\. 1 new device is waiting for your approval\./);
    expect(screen.getByTestId("safety-strict-switch").props.value).toBe(true);
    await fireEvent(screen.getByTestId("safety-strict-switch"), "valueChange", false);
    await waitFor(() => expect(contactTrust.setStrict).toHaveBeenCalledWith(peerUserId, false));
    await waitFor(() => expect(screen.getByTestId("safety-acknowledge").props.accessibilityState?.disabled).toBe(false));
    await user.press(screen.getByText("Approve new devices"));
    await waitFor(() => expect(contactTrust.acknowledge).toHaveBeenCalledWith(peerUserId));
  });

  it("a changed identity shows the warning and Accept new identity (no strict / verify controls)", async () => {
    const peerUserId = randomId("peer");
    expoRouter.useLocalSearchParams.mockReturnValue({ peerUserId });
    const { services, contactTrust } = safetyServices(peerUserId, { mikChanged: true, deviceCount: 0 });
    const user = userEvent.setup();
    await renderWithServices(<SafetyNumberScreen />, services);

    await waitFor(() => expect(screen.getByTestId("safety-mik-changed")).toBeTruthy());
    expect(screen.queryByTestId("safety-strict-switch")).toBeNull();
    expect(screen.queryByTestId("safety-mark-verified")).toBeNull();
    await user.press(screen.getByTestId("safety-accept-identity"));
    await waitFor(() => {
      expect(contactTrust.acceptMikChange).toHaveBeenCalledWith(peerUserId);
      expect(services.syncService.retryIdentityQuarantine).toHaveBeenCalledWith(peerUserId);
      expect(expoRouter.useRouter().back).toHaveBeenCalled();
    });
  });

  it("shows why verifying failed (e.g. this device has no account key yet)", async () => {
    const peerUserId = randomId("peer");
    expoRouter.useLocalSearchParams.mockReturnValue({ peerUserId });
    const { services, contactTrust } = safetyServices(peerUserId);
    contactTrust.markVerified.mockRejectedValue(new Error("This device can't verify contacts yet."));
    const user = userEvent.setup();
    await renderWithServices(<SafetyNumberScreen />, services);
    await waitFor(() => expect(screen.getByTestId("safety-mark-verified").props.accessibilityState?.disabled).toBe(false));
    await user.press(screen.getByTestId("safety-mark-verified"));
    await waitFor(() => expect(screen.getByTestId("safety-error").props.children).toBe("This device can't verify contacts yet."));
  });

  it("P2-11: shows stale-USK sync note when uskStale is true (and hides it when false or mikChanged)", async () => {
    const peerUserId = randomId("peer");
    expoRouter.useLocalSearchParams.mockReturnValue({ peerUserId });

    // 1) uskStale = false -> no stale note
    const normal = safetyServices(peerUserId);
    const { unmount } = await renderWithServices(<SafetyNumberScreen />, normal.services);
    await waitFor(() => expect(screen.getByTestId("safety-verified-state")).toBeTruthy());
    expect(screen.queryByTestId("safety-stale-usk-note")).toBeNull();
    await unmount();

    // 2) uskStale = true -> note is shown
    const staleLink = mockDeviceLinkService({ uskStale: true });
    const contactTrust = mockContactTrust();
    contactTrust.statuses.set(peerUserId, trustStatus(peerUserId, { safetyNumber: digits() }));
    const staleServices = mockAppServices({
      contactTrust: contactTrust as never,
      identityAlerts: mockIdentityAlerts() as never,
      deviceLinkService: staleLink as never,
    });
    const staleRender = await renderWithServices(<SafetyNumberScreen />, staleServices);
    await waitFor(() => expect(screen.getByTestId("safety-stale-usk-note")).toBeTruthy());

    // Reactive store update: once uskStale clears, note disappears
    await act(() => {
      staleLink.store.setState({ uskStale: false });
    });
    await waitFor(() => expect(screen.queryByTestId("safety-stale-usk-note")).toBeNull());
    await staleRender.unmount();

    // 3) uskStale = true + mikChanged = true -> note is hidden while MIK-changed warning is shown
    const mikChangedTrust = mockContactTrust();
    mikChangedTrust.statuses.set(peerUserId, trustStatus(peerUserId, { safetyNumber: digits(), mikChanged: true }));
    const mikChangedServices = mockAppServices({
      contactTrust: mikChangedTrust as never,
      identityAlerts: mockIdentityAlerts() as never,
      deviceLinkService: mockDeviceLinkService({ uskStale: true }) as never,
    });
    await renderWithServices(<SafetyNumberScreen />, mikChangedServices);
    await waitFor(() => expect(screen.getByTestId("safety-mik-changed")).toBeTruthy());
    expect(screen.queryByTestId("safety-stale-usk-note")).toBeNull();
  });

  it("P2-14: shows contact approval-rule history (empty and populated) and hides it when MIK changed", async () => {
    const peerUserId = randomId("peer");
    expoRouter.useLocalSearchParams.mockReturnValue({ peerUserId });

    // 1) Empty history shows empty note
    const empty = safetyServices(peerUserId);
    const firstRender = await renderWithServices(<SafetyNumberScreen />, empty.services);
    await waitFor(() => expect(screen.getByTestId("contact-policy-history-empty")).toBeTruthy());
    expect(screen.getByText("No rule changes recorded.")).toBeTruthy();
    await firstRender.unmount();

    // 2) Populated history shows Stricter/Looser entries with generic Device / Recovery code signers
    const entries: PolicyHistoryEntry[] = [
      {
        version: 4,
        issuedAt: Date.UTC(2026, 11, 22, 16, 15),
        weakens: true,
        direction: "looser",
        before: { pendingWindowHours: 72, addMode: "cosign", removeByDevices: "off" },
        after: DEFAULT_POLICY,
        changes: ["Waiting time: 72 h → 48 h", "New devices: two devices → waiting time"],
        signerKind: "MIK",
        signerDeviceIds: [],
        signerLabel: "Recovery code",
      },
      {
        version: 3,
        issuedAt: Date.UTC(2026, 11, 20, 8, 0),
        weakens: false,
        direction: "stricter",
        before: DEFAULT_POLICY,
        after: { pendingWindowHours: 72, addMode: "cosign", removeByDevices: "off" },
        changes: ["Waiting time: 48 h → 72 h", "New devices: waiting time → two devices"],
        signerKind: "DSK",
        signerDeviceIds: ["peer-dev-1"],
        signerLabel: "Device",
      },
    ];
    const contactTrust = mockContactTrust();
    contactTrust.statuses.set(peerUserId, trustStatus(peerUserId, { safetyNumber: digits() }));
    const populatedServices = mockAppServices({
      contactTrust: contactTrust as never,
      identityAlerts: mockIdentityAlerts() as never,
      peerDirectory: {
        subscribe: jest.fn(() => () => undefined),
        policyHistoryFor: jest.fn(async () => entries),
      } as never,
    });
    const secondRender = await renderWithServices(<SafetyNumberScreen />, populatedServices);
    await waitFor(() => expect(screen.getByTestId("contact-policy-history-item-4")).toBeTruthy());
    expect(screen.getByTestId("contact-policy-history-item-3")).toBeTruthy();
    expect(screen.getByText("Looser")).toBeTruthy();
    expect(screen.getByText("Stricter")).toBeTruthy();
    expect(screen.getByText("Approved with Recovery code")).toBeTruthy();
    expect(screen.getByText("Approved by Device")).toBeTruthy();
    await secondRender.unmount();

    // 3) Hidden while MIK-changed warning is shown
    const mikChanged = safetyServices(peerUserId, { mikChanged: true, deviceCount: 0 });
    await renderWithServices(<SafetyNumberScreen />, mikChanged.services);
    await waitFor(() => expect(screen.getByTestId("safety-mik-changed")).toBeTruthy());
    expect(screen.queryByTestId("contact-policy-history-section")).toBeNull();
  });
});

describe("identityBannerText", () => {
  it("covers changed identity, device add/remove and unverifiable lists", () => {
    const store = mockIdentityAlerts();
    const u = randomId("u");
    expect(identityBannerText("Bob", [], false)).toBeNull();
    expect(identityBannerText("Bob", [], true)).toMatchObject({ blocking: true, title: "Identity changed" });
    expect(identityBannerText("Bob", [], true, "group")!.body).toMatch(/group messages/);
    store.raise({ kind: "contact_device_added", key: "1", userId: u, detail: "" });
    store.raise({ kind: "contact_device_removed", key: "2", userId: u, detail: "" });
    store.raise({ kind: "contact_chain_invalid", key: "3", userId: u, detail: "" });
    const t = identityBannerText("Bob", store.unseenFor(u), false)!;
    expect(t.blocking).toBe(false);
    expect(t.body).toMatch(/Bob added a new device\. Bob removed a device\. Bob's device list could not be verified/);
  });
});

function roomServices(opts: { peerUserId: string; chatId: string; contactTrust: ReturnType<typeof mockContactTrust>; identityAlerts: IdentityAlertStore; members?: { userId: string; username: string }[] }) {
  return mockAppServices({
    contactTrust: opts.contactTrust as never,
    identityAlerts: opts.identityAlerts as never,
    messageStore: { listByConversation: jest.fn(async () => []) } as never,
    conversationStore: {
      getById: jest.fn(async () => ({ id: opts.chatId, peerUserId: opts.peerUserId, peerDeviceId: randomId("dev"), peerUsername: "bob" })),
    } as never,
    attachmentStore: { get: jest.fn(async () => null) } as never,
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
    identityStore: { getLocalIdentity: jest.fn(async () => ({ userId: randomId("me"), deviceId: randomId("d") })) } as never,
    groupStore: {
      getGroup: jest.fn(async () => ({ id: opts.chatId })),
      touchPreview: jest.fn(),
      listMembers: jest.fn(async () => (opts.members ?? []).map((m) => ({ ...m, groupId: opts.chatId, role: "member", joinedAt: 0, leftAt: null }))),
    } as never,
  });
}

describe("identity banners", () => {
  it("ChatRoom: a new device shows a banner; OK acknowledges, Review opens the safety number", async () => {
    const peerUserId = randomId("peer");
    const chatId = randomId("cid");
    expoRouter.useLocalSearchParams.mockReturnValue({ id: chatId, name: "Bob" });
    const identityAlerts = mockIdentityAlerts();
    const contactTrust = mockContactTrust();
    contactTrust.status.mockImplementation(async (u: string) => trustStatus(u, { unseenAlerts: identityAlerts.unseenFor(u) }));
    contactTrust.acknowledge.mockImplementation(async (u: string) => void identityAlerts.markSeenFor(u));
    await renderWithServices(<ChatRoomScreen />, roomServices({ peerUserId, chatId, contactTrust, identityAlerts }));
    await waitFor(() => expect(contactTrust.status).toHaveBeenCalledWith(peerUserId));
    expect(screen.queryByTestId("identity-alert-banner")).toBeNull();

    await act(() => {
      identityAlerts.raise({ kind: "contact_device_added", key: `${peerUserId}:2`, userId: peerUserId, detail: "" });
    });
    await waitFor(() => expect(screen.getByText(/Bob added a new device\./)).toBeTruthy());
    await fireEvent.press(screen.getByTestId("identity-alert-review"));
    expect(expoRouter.useRouter().push).toHaveBeenCalledWith(expect.objectContaining({ pathname: "/safety-number", params: expect.objectContaining({ peerUserId }) }));
    await fireEvent.press(screen.getByTestId("identity-alert-dismiss"));
    await waitFor(() => expect(screen.queryByTestId("identity-alert-banner")).toBeNull());
    expect(contactTrust.acknowledge).toHaveBeenCalledWith(peerUserId);
  });

  it("ChatRoom: a changed identity shows the blocking banner without an OK button", async () => {
    const peerUserId = randomId("peer");
    const chatId = randomId("cid");
    expoRouter.useLocalSearchParams.mockReturnValue({ id: chatId, name: "Bob" });
    const contactTrust = mockContactTrust();
    contactTrust.statuses.set(peerUserId, trustStatus(peerUserId, { mikChanged: true }));
    await renderWithServices(<ChatRoomScreen />, roomServices({ peerUserId, chatId, contactTrust, identityAlerts: mockIdentityAlerts() }));
    await waitFor(() => expect(screen.getByText(/Bob's identity changed\. Sending is blocked/)).toBeTruthy());
    expect(screen.queryByTestId("identity-alert-dismiss")).toBeNull();
    expect(screen.getByText("Check safety number")).toBeTruthy();
  });

  it("GroupRoom: members' alerts show one banner (changed identity first); OK acknowledges each member", async () => {
    const groupId = randomId("gid");
    const carol = { userId: randomId("carol"), username: "carol" };
    const dave = { userId: randomId("dave"), username: "dave" };
    expoRouter.useLocalSearchParams.mockReturnValue({ id: groupId, name: "G" });
    const identityAlerts = mockIdentityAlerts();
    const contactTrust = mockContactTrust();
    await renderWithServices(<GroupRoomScreen />, roomServices({ peerUserId: carol.userId, chatId: groupId, contactTrust, identityAlerts, members: [carol, dave] }));
    await waitFor(() => expect(screen.getByTestId("group-composer-input")).toBeTruthy());
    expect(screen.queryByTestId("group-identity-alert-banner")).toBeNull();

    await act(() => {
      identityAlerts.raise({ kind: "contact_device_added", key: `${carol.userId}:2`, userId: carol.userId, detail: "" });
    });
    await waitFor(() => expect(screen.getByText(/carol added a new device\./)).toBeTruthy());
    await act(() => {
      identityAlerts.raise({ kind: "contact_mik_changed", key: `${dave.userId}:m`, userId: dave.userId, detail: "" });
    });
    await waitFor(() => expect(screen.getByText(/dave's identity changed\. They won't get your group messages/)).toBeTruthy());
    expect(screen.getByText(/1 more member also changed/)).toBeTruthy();
    await fireEvent.press(screen.getByTestId("identity-alert-review"));
    expect(expoRouter.useRouter().push).toHaveBeenCalledWith({ pathname: "/safety-number", params: { peerUserId: dave.userId } });

    await act(() => {
      identityAlerts.markSeenFor(dave.userId);
    });
    await waitFor(() => expect(screen.getByTestId("identity-alert-dismiss")).toBeTruthy());
    await fireEvent.press(screen.getByTestId("identity-alert-dismiss"));
    await waitFor(() => expect(contactTrust.acknowledge).toHaveBeenCalledWith(carol.userId));
  });
});
