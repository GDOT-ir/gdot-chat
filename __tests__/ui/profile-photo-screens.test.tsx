import React from "react";
import { cleanup, fireEvent, screen, userEvent, waitFor } from "@testing-library/react-native";

import ProfileScreen from "@/app/(tabs)/profile";
import GroupInfoScreen from "@/app/GroupInfo";
import SafetyNumberScreen from "@/app/safety-number";
import { mockAppServices, mockContactTrust, mockIdentityAlerts, randomId, renderWithServices, trustStatus } from "./helpers";

describe("Encrypted profile photo screens", () => {
  afterEach(async () => {
    await cleanup();
  });
  it("ProfileScreen loaded state: tapping own-profile-avatar opens profile-photo-preview-modal", async () => {
    const ownPhotoBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const services = mockAppServices({
      profileStore: {
        get: jest.fn(async () => ({
          displayName: "Arian Mobasher",
          bio: "",
          phoneE164: "",
          birthday: "",
        })),
        save: jest.fn(async () => undefined),
      } as never,
      authStore: {
        getUserId: jest.fn(async () => "me-uid"),
        getDeviceId: jest.fn(async () => "me-dev"),
        getUsername: jest.fn(async () => "arian"),
      } as never,
      conversationStore: {
        count: jest.fn(async () => 0),
        listAll: jest.fn(async () => []),
      } as never,
      identityStore: {
        getLocalIdentity: jest.fn(async () => ({
          userId: "me-uid",
          deviceId: randomId("dev"),
          registrationId: 1,
          username: "arian",
        })),
      } as never,
      profilePhotoStore: {
        getOwn: jest.fn(async () => ({
          visibility: "chats_and_groups",
          shareName: false,
          rev: 1,
          authorDeviceId: randomId("dev"),
          versionId: randomId("ver"),
          profileKey: new Uint8Array(32).fill(1),
          blobId: randomId("blob"),
          blobSha256: new Uint8Array(32),
          blobSize: 4,
          serverDomain: null,
          downloadToken: null,
          cipherPath: "p",
          preview: null,
          pendingUpload: false,
          pendingRotation: false,
          updatedAt: Date.now(),
        })),
      } as never,
      profilePhotoService: {
        getOwnDecryptedPhoto: jest.fn(async () => ownPhotoBytes),
        subscribe: jest.fn(() => () => undefined),
      } as never,
    });

    const user = userEvent.setup();
    await renderWithServices(<ProfileScreen />, services);

    await waitFor(() => {
      expect(screen.getByTestId("own-profile-avatar-image")).toBeTruthy();
    });
    expect(screen.queryByTestId("profile-photo-preview-modal")).toBeNull();

    await user.press(screen.getByTestId("own-profile-avatar"));

    await waitFor(() => {
      expect(screen.getByTestId("profile-photo-preview-modal")).toBeTruthy();
    });
    await user.press(screen.getByTestId("profile-photo-preview-close"));
    await waitFor(() => {
      expect(screen.queryByTestId("profile-photo-preview-modal")).toBeNull();
    });
  });

  it("GroupInfo self-tap does not navigate to /safety-number, while tapping another member does", async () => {
    const expoRouter = jest.requireMock("expo-router") as {
      useLocalSearchParams: jest.Mock;
      useRouter: () => { push: jest.Mock; back: jest.Mock; replace: jest.Mock };
    };
    expoRouter.useRouter().push.mockClear();

    const groupId = randomId("grp");
    const selfId = randomId("self");
    const peerId = randomId("peer");
    expoRouter.useLocalSearchParams.mockReturnValue({ id: groupId, name: "Team" });

    const services = mockAppServices({
      authStore: {
        getUserId: jest.fn(async () => selfId),
      } as never,
      identityStore: {
        getLocalIdentity: jest.fn(async () => ({ userId: selfId, deviceId: randomId("dev"), username: "me" })),
      } as never,
      groupsApi: {
        listMembers: jest.fn(async () => [
          { userId: selfId, username: "me", role: "admin", joinedAt: new Date().toISOString(), leftAt: null },
          { userId: peerId, username: "alice", role: "member", joinedAt: new Date().toISOString(), leftAt: null },
        ]),
      } as never,
      contactTrust: {
        status: jest.fn(async (id: string) => trustStatus(id, { verified: true })),
      } as never,
    });

    await renderWithServices(<GroupInfoScreen />, services);

    await screen.findByTestId("member-safety-me");
    await fireEvent.press(screen.getByTestId("member-safety-me"));
    await new Promise((r) => setTimeout(r, 10));
    expect(expoRouter.useRouter().push).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByTestId("member-safety-alice"));
    await waitFor(() => {
      expect(expoRouter.useRouter().push).toHaveBeenCalledWith({
        pathname: "/safety-number",
        params: { peerUserId: peerId },
      });
    });
  });

  it("SafetyNumber hides block button for self (case-insensitive)", async () => {
    const expoRouter = jest.requireMock("expo-router") as {
      useLocalSearchParams: jest.Mock;
    };

    const selfLower = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
    const selfUpper = selfLower.toUpperCase();
    expoRouter.useLocalSearchParams.mockReturnValue({ peerUserId: selfUpper });
    const ct1 = mockContactTrust();
    ct1.statuses.set(selfUpper, trustStatus(selfUpper, { safetyNumber: "1".repeat(60) }));
    const servicesSelf = mockAppServices({
      profilePhotoService: {
        resolvePeerProfile: jest.fn(async () => ({ userId: selfUpper, displayName: null, fullPhotoBytes: null, previewBytes: null, state: "none" })),
        subscribe: jest.fn(() => () => undefined),
      } as never,
      authStore: { getUserId: jest.fn(async () => selfLower) } as never,
      identityStore: {
        getLocalIdentity: jest.fn(async () => ({ userId: selfLower, deviceId: randomId("dev"), username: "me" })),
      } as never,
      contactTrust: ct1 as never,
      identityAlerts: mockIdentityAlerts() as never,
    });

    await renderWithServices(<SafetyNumberScreen />, servicesSelf);
    await waitFor(() => expect(screen.getByTestId("safety-number-code")).toBeTruthy());
    expect(screen.queryByTestId("contact-block-button")).toBeNull();
  });

  it("SafetyNumber unblocks mixed-case peerUserId using user:<lowercase>", async () => {
    const expoRouter = jest.requireMock("expo-router") as {
      useLocalSearchParams: jest.Mock;
    };
    const selfLower = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
    const peerMixed = "F0E1D2C3-B4A5-4968-8776-655443322110";
    expoRouter.useLocalSearchParams.mockReturnValue({ peerUserId: peerMixed });
    const ct2 = mockContactTrust();
    ct2.statuses.set(peerMixed, trustStatus(peerMixed, { safetyNumber: "2".repeat(60) }));
    const unblockSender = jest.fn(async () => undefined);
    const servicesPeer = mockAppServices({
      profilePhotoService: {
        resolvePeerProfile: jest.fn(async () => ({ userId: peerMixed, displayName: "Bob", fullPhotoBytes: null, previewBytes: null, state: "none" })),
        subscribe: jest.fn(() => () => undefined),
      } as never,
      authStore: { getUserId: jest.fn(async () => selfLower) } as never,
      identityStore: {
        getLocalIdentity: jest.fn(async () => ({ userId: selfLower, deviceId: randomId("dev"), username: "me" })),
      } as never,
      contactTrust: ct2 as never,
      identityAlerts: mockIdentityAlerts() as never,
      syncService: {
        listBlockedSenders: jest.fn(async () => [{ senderUserId: peerMixed, senderKey: `user:${peerMixed.toLowerCase()}` }]),
        unblockSender,
        blockSender: jest.fn(async () => undefined),
      } as never,
    });

    await renderWithServices(<SafetyNumberScreen />, servicesPeer);
    await waitFor(() => expect(screen.getByTestId("contact-blocked-badge")).toBeTruthy());
    await fireEvent.press(screen.getByTestId("contact-block-button"));
    await waitFor(() => {
      expect(unblockSender).toHaveBeenCalledWith(`user:${peerMixed.toLowerCase()}`);
    });
  });
});
