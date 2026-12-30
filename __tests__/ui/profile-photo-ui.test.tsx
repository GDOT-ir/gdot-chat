import React from "react";
import { fireEvent, screen, userEvent, waitFor } from "@testing-library/react-native";

import { PeerAvatar } from "@/components/peer-avatar";
import { ProfilePrivacyCard } from "@/components/privacy/profile-privacy-card";
import { ProfileAvatar } from "@/components/profile-avatar";
import { ProfilePhotoPreviewModal } from "@/components/profile-photo-preview-modal";
import { t } from "@/lib/i18n";
import type { ProfileVisibility } from "@/lib/protocol/profile-payload";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

describe("Encrypted profile photo UI", () => {
  it("ProfileAvatar renders full photo when photoUri is provided", async () => {
    const services = mockAppServices();
    await renderWithServices(
      <ProfileAvatar testID="av" initials="AM" photoUri="data:image/jpeg;base64,AAAA" previewUri="data:image/jpeg;base64,BBBB" />,
      services,
    );
    expect(screen.getByTestId("av-image")).toBeTruthy();
    expect(screen.queryByTestId("av-preview")).toBeNull();
  });

  it("ProfileAvatar falls back to blurred preview when full photo is absent", async () => {
    const services = mockAppServices();
    await renderWithServices(
      <ProfileAvatar testID="av" initials="AM" photoUri={null} previewUri="data:image/jpeg;base64,BBBB" />,
      services,
    );
    expect(screen.queryByTestId("av-image")).toBeNull();
    expect(screen.getByTestId("av-preview")).toBeTruthy();
  });

  it("ProfileAvatar falls back to initials when both photo and preview are absent", async () => {
    const services = mockAppServices();
    await renderWithServices(
      <ProfileAvatar testID="av" initials="AM" photoUri={null} previewUri={null} />,
      services,
    );
    expect(screen.getByTestId("av-initials")).toBeTruthy();
    expect(screen.getByText("AM")).toBeTruthy();
  });

  it("PeerAvatar enforces previewOnly mode for message requests", async () => {
    const uid = randomId("peer");
    const resolvePeerProfile = jest.fn(async () => ({
      userId: uid,
      displayName: "Remote Friend",
      fullPhotoBytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      previewBytes: new Uint8Array([0xff, 0xd8, 0x01, 0xd9]),
      state: "deferred" as const,
    }));

    const services = mockAppServices({
      profilePhotoService: {
        resolvePeerProfile,
        subscribe: jest.fn(() => () => undefined),
      } as never,
    });

    await renderWithServices(
      <PeerAvatar testID="req-av" userId={uid} fallbackLabel="stranger" previewOnly />,
      services,
    );

    await waitFor(() => {
      expect(screen.getByTestId("req-av-preview")).toBeTruthy();
    });
    expect(screen.queryByTestId("req-av-image")).toBeNull();
  });

  it("ProfilePrivacyCard updates visibility and Share my name toggle", async () => {
    let visibility: ProfileVisibility = "chats_and_groups";
    let shareName = false;
    const listeners = new Set<() => void>();

    const setVisibility = jest.fn(async (next: ProfileVisibility) => {
      visibility = next;
      listeners.forEach((fn) => fn());
    });
    const setShareName = jest.fn(async (enabled: boolean) => {
      shareName = enabled;
      listeners.forEach((fn) => fn());
    });

    const services = mockAppServices({
      profilePhotoStore: {
        getOwn: jest.fn(async () => ({
          id: 1,
          visibility,
          shareName,
          rev: 1,
          revDeviceId: randomId("dev"),
          versionId: null,
          profileKey: null,
          blobId: null,
          blobSha256: null,
          blobSize: null,
          cipherPath: null,
          previewBytes: null,
          updatedAt: Date.now(),
        })),
      } as never,
      profilePhotoService: {
        getOwnDecryptedPhoto: jest.fn(async () => null),
        setVisibility,
        setShareName,
        subscribe: jest.fn((fn: () => void) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        }),
      } as never,
    });

    const user = userEvent.setup();
    await renderWithServices(<ProfilePrivacyCard />, services);

    await waitFor(() => {
      expect(screen.getByTestId("profile-privacy-card")).toBeTruthy();
    });

    await user.press(screen.getByTestId("privacy-profile-visibility-chats"));
    await waitFor(() => {
      expect(setVisibility).toHaveBeenCalledWith("chats");
    });

    fireEvent(screen.getByTestId("privacy-share-name-toggle"), "valueChange", true);
    await waitFor(() => {
      expect(setShareName).toHaveBeenCalledWith(true);
    });
  });

  it("ProfilePhotoPreviewModal renders image and invokes onClose", async () => {
    const onClose = jest.fn();
    const services = mockAppServices();
    const user = userEvent.setup();

    await renderWithServices(
      <ProfilePhotoPreviewModal visible photoUri="data:image/jpeg;base64,AAAA" onClose={onClose} />,
      services,
    );

    expect(screen.getByTestId("profile-photo-preview-image")).toBeTruthy();
    await user.press(screen.getByTestId("profile-photo-preview-close"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
  it("room.info English i18n key is defined (no hardcoded Info string)", () => {
    expect(t("room.info")).toBe("Info");
  });
});
