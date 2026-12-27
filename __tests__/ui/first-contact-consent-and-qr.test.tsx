/**
 * SEC-95 + FEAT-47 UI tests:
 *  - Inline first-contact consent notice is rendered with the exact text.
 *  - RoomComposer blocks sending until user confirms (and confirms via syncService).
 *  - ContactQrScreen renders QR + fragment-only invite link (never query '?'), accepts valid
 *    links, and rejects expired or tampered links with clear alert text.
 */
import React from "react";
import { ed25519 } from "@noble/curves/ed25519.js";
import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";
import { Alert } from "react-native";
import { useRouter } from "expo-router";

import ContactQrScreen from "@/app/contact-qr";
import { FirstContactConsentBanner } from "@/components/chat/first-contact-consent-banner";
import { RoomComposer } from "@/components/chat/room-composer";
import { useComposerDraft } from "@/hooks/use-composer-draft";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import { generateDeliveryAccessKey } from "@/lib/crypto/sealed-sender";
import { revealUskSeed } from "@/lib/identity/account-setup";
import {
  CONTACT_INVITE_SCHEME,
  createSignedContactInvite,
  encodeContactInviteLink,
  type ContactInvitePayloadV1,
} from "@/lib/identity/contact-qr";
import { consumePendingContactInvite, setPendingContactInvite } from "@/lib/navigation/pending-contact-invite";
import { FIRST_CONTACT_CONSENT_NOTICE } from "@/lib/session/sealed-sender/first-contact-consent";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

jest.mock("@/lib/identity/account-setup", () => ({
  revealUskSeed: jest.fn(),
}));

jest.mock("@/lib/servers/active-profile", () => ({
  ...jest.requireActual("@/lib/servers/active-profile"),
  activeProfile: () => ({ id: "p-test", serverId: "550e8400-e29b-41d4-a716-446655440000" }),
}));

jest.mock("@/hooks/use-voice-recorder", () => ({
  useVoiceRecorder: () => ({
    isRecording: false,
    isLocked: false,
    elapsedMs: 0,
    lock: jest.fn(),
    start: jest.fn(async () => true),
    finish: jest.fn(async () => null),
    discard: jest.fn(async () => undefined),
    audioRecorder: {},
  }),
}));

function makeAccount(seedByte: number, userId: string, deviceId: string) {
  const mikSeed = new Uint8Array(32).fill(seedByte);
  const uskSeed = new Uint8Array(32).fill(seedByte + 23);
  const mikPublic = ed25519.getPublicKey(mikSeed);
  const uskPublic = ed25519.getPublicKey(uskSeed);
  const stored = {
    signed: {
      body: new Uint8Array(0),
      signer: { kind: "MIK" },
      sigs: [],
      list: {
        accountId: userId,
        version: 1,
        prevHash: new Uint8Array(32),
        issuedAt: Date.now(),
        mikPublic,
        uskPublic,
        uskCertSig: ed25519.sign(uskPublic, mikSeed),
        policy: { pendingWindowHours: 48, addMode: "pending", removeByDevices: "off" },
        devices: [{ deviceId, state: "ACTIVE" }],
        removed: [],
      },
    },
    listHash: new Uint8Array(32),
    verifiedAt: Date.now(),
  };
  return { userId, deviceId, mikPublic, uskSeed, stored };
}

function ComposerHarness({ conversationId }: { conversationId: string }) {
  const { draft, getDraft, setDraft, clearDraft } = useComposerDraft(conversationId);
  const onReload = React.useCallback(async () => undefined, []);
  return (
    <RoomComposer
      mode="direct"
      conversationId={conversationId}
      draft={draft}
      getDraft={getDraft}
      setDraft={setDraft}
      clearDraft={clearDraft}
      sendBlockMessage={null}
      composerBlocked={null}
      onReloadMessages={onReload}
      testIDs={{
        input: "composer-input",
        attach: "composer-attach",
        attachPrefix: "composer-attach",
        recordHint: "composer-hint",
        sendButton: "composer-send",
      }}
    />
  );
}

describe("SEC-95 FirstContactConsentBanner & RoomComposer gating", () => {
  it("shows the exact inline consent notice and triggers onConfirm", async () => {
    const onConfirm = jest.fn();
    await renderWithServices(<FirstContactConsentBanner visible onConfirm={onConfirm} />);

    expect(screen.getByTestId("first-contact-consent-banner")).toBeTruthy();
    expect(screen.getByText(FIRST_CONTACT_CONSENT_NOTICE)).toBeTruthy();

    await fireEvent.press(screen.getByTestId("first-contact-consent-confirm"));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("blocks RoomComposer send until consent is confirmed, then confirms via syncService", async () => {
    const convId = randomId("conv");
    const sendTextMessage = jest.fn(async () => undefined);
    const confirmFirstContactIdentified = jest.fn(async () => undefined);
    const needsFirstContactConsent = jest.fn(async () => true);

    const services = mockAppServices({
      syncService: {
        needsFirstContactConsent,
        confirmFirstContactIdentified,
        sendTextMessage,
        onMessagesChanged: () => () => undefined,
      } as never,
    });

    await renderWithServices(<ComposerHarness conversationId={convId} />, services);

    await waitFor(() => {
      expect(screen.getByTestId("first-contact-consent-banner")).toBeTruthy();
    });
    expect(screen.getByText(FIRST_CONTACT_CONSENT_NOTICE)).toBeTruthy();

    // Typing and pressing send MUST NOT call sendTextMessage before confirmation.
    await fireEvent.changeText(screen.getByTestId("composer-input"), "Hello stranger");
    await waitFor(() => expect(screen.getByTestId("composer-send")).toBeTruthy());
    await fireEvent.press(screen.getByTestId("composer-send"));
    expect(sendTextMessage).not.toHaveBeenCalled();

    // Confirming calls confirmFirstContactIdentified and hides banner.
    await fireEvent.press(screen.getByTestId("first-contact-consent-confirm"));
    await waitFor(() => {
      expect(confirmFirstContactIdentified).toHaveBeenCalledWith(convId);
    });
    await waitFor(() => {
      expect(screen.queryByTestId("first-contact-consent-banner")).toBeNull();
    });
  });
});

describe("FEAT-47 ContactQrScreen", () => {
  it("renders signed fragment-only QR/link and accepts valid vs rejects expired/tampered links", async () => {
    const alice = makeAccount(11, randomId("alice"), randomId("dev-a"));
    const aliceLinkedDev = randomId("dev-a2");
    const aliceLinkedDk = bytesToBase64(generateDeliveryAccessKey());
    alice.stored.signed.list.devices.push({ deviceId: aliceLinkedDev, state: "ACTIVE" });
    const bob = makeAccount(29, randomId("bob"), randomId("dev-b"));
    const aliceDk = bytesToBase64(generateDeliveryAccessKey());
    const bobDk = bytesToBase64(generateDeliveryAccessKey());

    (revealUskSeed as jest.Mock).mockResolvedValue(alice.uskSeed.slice());

    const rememberPeerDeliveryKey = jest.fn(async () => true);
    const upsertConv = jest.fn(async () => undefined);
    const broadcastSpy = jest.fn(async () => undefined);
    const rotateSpy = jest.fn(async () => bytesToBase64(generateDeliveryAccessKey()));

    const services = mockAppServices({
      getLocalServerDomain: jest.fn(async () => "fed.example.org"),
      ownIdentityStore: { get: jest.fn(async () => ({ userId: alice.userId })) } as never,
      identityStore: {
        getLocalIdentity: jest.fn(async () => ({ userId: alice.userId, deviceId: alice.deviceId })),
      } as never,
      deviceListStore: {
        latest: jest.fn(async (uid: string) =>
          uid === alice.userId ? alice.stored : uid === bob.userId ? bob.stored : null,
        ),
      } as never,
      peerDirectory: {
        verifiedDevices: jest.fn(async (uid: string) =>
          uid === bob.userId
            ? { userId: bob.userId, devices: [{ deviceId: bob.deviceId }], blocked: null, version: 1 }
            : { userId: uid, devices: [], blocked: "no_verified_list", version: 0 },
        ),
      } as never,
      sealedSenderService: {
        getOwnDeliveryKeyBase64: jest.fn(async () => aliceDk),
        getOwnDevicesDeliveryKeys: jest.fn(async () => [
          { deviceId: alice.deviceId, dk: aliceDk },
          { deviceId: aliceLinkedDev, dk: aliceLinkedDk },
        ]),
        rememberPeerDeliveryKey,
        rotateDeliveryAccessKey: rotateSpy,
      } as never,
      groupSenderKeyService: {
        broadcastOwnPeerDeliveryKeyToAllGroups: broadcastSpy,
      } as never,
      conversationStore: {
        getByPeer: jest.fn(async () => null),
        upsert: upsertConv,
      } as never,
    });

    await renderWithServices(<ContactQrScreen />, services);

    await waitFor(() => {
      expect(screen.getByTestId("contact-qr-code-container")).toBeTruthy();
    });
    expect(screen.getByTestId("contact-qr-device-count").props.children.join("")).toBe("Included devices: 2");
    const linkText = screen.getByTestId("contact-qr-link-text").props.children as string;
    const decoded = JSON.parse(Buffer.from(linkText.split("#")[1]!, "base64url").toString("utf8")) as { serverDomain: string; devices: { deviceId: string; dk: string }[] };
    expect(decoded.serverDomain).toBe("fed.example.org");
    expect(decoded.devices).toHaveLength(2);
    expect(decoded.devices.some((d) => d.deviceId === aliceLinkedDev && d.dk === aliceLinkedDk)).toBe(true);
    expect(linkText.startsWith(CONTACT_INVITE_SCHEME)).toBe(true);
    expect(linkText.includes("?")).toBe(false);

    // Rotate delegates group broadcast to SealedSenderService hook (no duplicate manual call).
    await fireEvent.press(screen.getByTestId("contact-qr-rotate-button"));
    await waitFor(() => expect(rotateSpy).toHaveBeenCalledTimes(1));
    expect(broadcastSpy).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByTestId("contact-qr-tab-scan"));
    await waitFor(() => expect(screen.getByTestId("contact-qr-paste-input")).toBeTruthy());

    // 1. Expired link rejected
    const expiredPayload = createSignedContactInvite({
      userId: bob.userId,
      serverDomain: "chat.example.com",
      devices: [{ deviceId: bob.deviceId, dk: bobDk }],
      mikPublic: bob.mikPublic,
      uskSeed: bob.uskSeed,
      issuedAt: Date.now() - 120_000,
      ttlMs: 1_000,
    });
    await fireEvent.changeText(
      screen.getByTestId("contact-qr-paste-input"),
      encodeContactInviteLink(expiredPayload),
    );
    await fireEvent.press(screen.getByTestId("contact-qr-verify-button"));
    await waitFor(() => {
      expect(screen.getByTestId("contact-qr-error").props.children).toMatch(/expired/i);
    });
    expect(rememberPeerDeliveryKey).not.toHaveBeenCalled();

    // 2. Tampered link rejected
    const goodPayload = createSignedContactInvite({
      userId: bob.userId,
      serverDomain: "chat.example.com",
      devices: [{ deviceId: bob.deviceId, dk: bobDk }],
      mikPublic: bob.mikPublic,
      uskSeed: bob.uskSeed,
      issuedAt: Date.now(),
      ttlMs: 60_000,
    });
    const tampered: ContactInvitePayloadV1 = {
      ...goodPayload,
      devices: [{ deviceId: bob.deviceId, dk: bytesToBase64(generateDeliveryAccessKey()) }],
    };
    await fireEvent.changeText(
      screen.getByTestId("contact-qr-paste-input"),
      encodeContactInviteLink(tampered),
    );
    await fireEvent.press(screen.getByTestId("contact-qr-verify-button"));
    await waitFor(() => {
      expect(screen.getByTestId("contact-qr-error").props.children).toMatch(/invalid or tampered/i);
    });
    expect(rememberPeerDeliveryKey).not.toHaveBeenCalled();

    // 3. Valid link accepted and stores Bob's dk
    await fireEvent.changeText(
      screen.getByTestId("contact-qr-paste-input"),
      encodeContactInviteLink(goodPayload),
    );
    await fireEvent.press(screen.getByTestId("contact-qr-verify-button"));
    await waitFor(() => {
      expect(rememberPeerDeliveryKey).toHaveBeenCalledWith(bob.deviceId, bobDk, goodPayload.issuedAt);
    });
    expect(upsertConv).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("contact-qr-status")).toBeTruthy();
  });

  it("FEAT-49 / FEAT-50 / FEAT-51: omits UUID serverId when unconfigured, navigates to existing.id, handles live deep links, and renders dark-on-light QR", async () => {
    consumePendingContactInvite();
    const alice = makeAccount(17, randomId("alice"), randomId("dev-a"));
    const bob = makeAccount(31, randomId("bob"), randomId("dev-b"));
    const aliceDk = bytesToBase64(generateDeliveryAccessKey());
    const bobDk = bytesToBase64(generateDeliveryAccessKey());
    (revealUskSeed as jest.Mock).mockResolvedValue(alice.uskSeed.slice());

    const routerMock = useRouter() as unknown as { replace: jest.Mock };
    routerMock.replace.mockClear();
    const alertSpy = jest.spyOn(Alert, "alert");

    const services = mockAppServices({
      getLocalServerDomain: jest.fn(async () => null),
      ownIdentityStore: { get: jest.fn(async () => ({ userId: alice.userId })) } as never,
      identityStore: {
        getLocalIdentity: jest.fn(async () => ({ userId: alice.userId, deviceId: alice.deviceId })),
      } as never,
      deviceListStore: {
        latest: jest.fn(async (uid: string) =>
          uid === alice.userId ? alice.stored : uid === bob.userId ? bob.stored : null,
        ),
      } as never,
      peerDirectory: {
        verifiedDevices: jest.fn(async (uid: string) =>
          uid === bob.userId
            ? { userId: bob.userId, devices: [{ deviceId: bob.deviceId }], blocked: null, version: 1 }
            : { userId: uid, devices: [], blocked: "no_verified_list", version: 0 },
        ),
      } as never,
      sealedSenderService: {
        getOwnDeliveryKeyBase64: jest.fn(async () => aliceDk),
        getOwnDevicesDeliveryKeys: jest.fn(async () => [{ deviceId: alice.deviceId, dk: aliceDk }]),
        rememberPeerDeliveryKey: jest.fn(async () => true),
        rotateDeliveryAccessKey: jest.fn(async () => aliceDk),
      } as never,
      conversationStore: {
        getByPeer: jest.fn(async () => ({
          id: "legacy-thread-99",
          peerUserId: bob.userId,
          peerUsername: "bob",
          peerDeviceId: bob.deviceId,
          lastMessagePreview: "",
          lastMessageAt: 1,
          unreadCount: 0,
        })),
        upsert: jest.fn(async () => undefined),
      } as never,
    });

    await renderWithServices(<ContactQrScreen />, services);

    await waitFor(() => {
      expect(screen.getByTestId("contact-qr-code-container")).toBeTruthy();
    });

    const qrContainer = screen.getByTestId("contact-qr-code-container");
    expect(qrContainer.props.style?.backgroundColor).toBe("#FFFFFF");

    const linkText = screen.getByTestId("contact-qr-link-text").props.children as string;
    const decoded = JSON.parse(Buffer.from(linkText.split("#")[1]!, "base64url").toString("utf8")) as { serverDomain: string };
    expect(decoded.serverDomain).toBe("");

    const livePayload = createSignedContactInvite({
      userId: bob.userId,
      serverDomain: "peer.example.org",
      devices: [{ deviceId: bob.deviceId, dk: bobDk }],
      mikPublic: bob.mikPublic,
      uskSeed: bob.uskSeed,
      issuedAt: Date.now(),
      ttlMs: 60_000,
    });
    const liveLink = encodeContactInviteLink(livePayload);
    await act(async () => {
      expect(setPendingContactInvite(liveLink)).toBe(true);
    });

    await waitFor(() => {
      expect(screen.getByTestId("contact-qr-paste-input").props.value).toBe(liveLink);
    });

    await fireEvent.press(screen.getByTestId("contact-qr-verify-button"));
    await waitFor(() => {
      expect(screen.getByTestId("contact-qr-status")).toBeTruthy();
    });

    const lastAlertCall = alertSpy.mock.calls[alertSpy.mock.calls.length - 1];
    const buttons = lastAlertCall?.[2] as { text?: string; onPress?: () => void }[] | undefined;
    buttons?.[0]?.onPress?.();

    expect(routerMock.replace).toHaveBeenCalledWith({
      pathname: "/ChatRoom",
      params: { id: "legacy-thread-99", name: bob.userId.slice(0, 8) },
    });
    alertSpy.mockRestore();
  });
});
