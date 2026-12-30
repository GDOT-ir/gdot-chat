import { useCallback, useEffect, useState } from "react";

import { bytesToBase64 } from "@/lib/crypto/encoding";
import { t } from "@/lib/i18n";
import {
  pickProfilePhotoFromCamera,
  pickProfilePhotoFromGallery,
} from "@/lib/media/profile-photo-pipeline";
import type { ProfileVisibility } from "@/lib/protocol/profile-payload";
import { useAppServices } from "@/lib/services/app-services-context";

/** Converts decrypted JPEG bytes into an in-memory data URI (no plaintext disk write). */
export function bytesToJpegDataUri(bytes: Uint8Array | null | undefined): string | null {
  if (!bytes || bytes.length === 0) return null;
  return `data:image/jpeg;base64,${bytesToBase64(bytes)}`;
}

export interface OwnProfilePhotoState {
  photoUri: string | null;
  visibility: ProfileVisibility;
  shareName: boolean;
  busy: boolean;
  error: string | null;
  pickFromGallery: () => Promise<void>;
  takePhoto: () => Promise<void>;
  removePhoto: () => Promise<void>;
  setVisibility: (next: ProfileVisibility) => Promise<void>;
  setShareName: (enabled: boolean) => Promise<void>;
  refresh: () => Promise<void>;
}

export function useOwnProfilePhoto(): OwnProfilePhotoState {
  const { profilePhotoService, profilePhotoStore } = useAppServices();
  const [photoUri, setPhotoUri] = useState<string | null>(null);
  const [visibility, setVisibilityState] = useState<ProfileVisibility>("chats_and_groups");
  const [shareName, setShareNameState] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!profilePhotoService || !profilePhotoStore) return;
    try {
      const own = await profilePhotoStore.getOwn();
      setVisibilityState(own.visibility);
      setShareNameState(own.shareName);
      const bytes = await profilePhotoService.getOwnDecryptedPhoto();
      setPhotoUri(bytesToJpegDataUri(bytes));
    } catch {
      // Keep previous state on transient lock/read error.
    }
  }, [profilePhotoService, profilePhotoStore]);

  useEffect(() => {
    let alive = true;
    const load = () => {
      if (!profilePhotoService || !profilePhotoStore) return;
      void Promise.all([
        profilePhotoStore.getOwn(),
        profilePhotoService.getOwnDecryptedPhoto(),
      ]).then(
        ([own, bytes]) => {
          if (!alive) return;
          setVisibilityState(own.visibility);
          setShareNameState(own.shareName);
          setPhotoUri(bytesToJpegDataUri(bytes));
        },
        () => undefined,
      );
    };
    load();
    const unsub = profilePhotoService?.subscribe?.(load);
    return () => {
      alive = false;
      unsub?.();
    };
  }, [profilePhotoService, profilePhotoStore]);

  const applyUri = useCallback(
    async (uri: string) => {
      if (!profilePhotoService) return;
      setBusy(true);
      setError(null);
      try {
        await profilePhotoService.setPhotoFromUri(uri);
        await refresh();
      } catch (e) {
        const msg = e instanceof Error && /audit|metadata|EXIF/i.test(e.message)
          ? t("profilePhoto.metadataStripFailed")
          : t("profilePhoto.uploadFailed");
        setError(msg);
      } finally {
        setBusy(false);
      }
    },
    [profilePhotoService, refresh],
  );

  const pickFromGallery = useCallback(async () => {
    setError(null);
    const res = await pickProfilePhotoFromGallery();
    if (res.status === "denied") {
      setError(t("profilePhoto.libraryPermissionDenied"));
      return;
    }
    if (res.status === "picked") {
      await applyUri(res.uri);
    }
  }, [applyUri]);

  const takePhoto = useCallback(async () => {
    setError(null);
    const res = await pickProfilePhotoFromCamera();
    if (res.status === "denied") {
      setError(t("profilePhoto.cameraPermissionDenied"));
      return;
    }
    if (res.status === "picked") {
      await applyUri(res.uri);
    }
  }, [applyUri]);

  const removePhoto = useCallback(async () => {
    if (!profilePhotoService) return;
    setBusy(true);
    setError(null);
    try {
      await profilePhotoService.removePhoto();
      await refresh();
    } catch {
      setError(t("profilePhoto.uploadFailed"));
    } finally {
      setBusy(false);
    }
  }, [profilePhotoService, refresh]);

  const setVisibility = useCallback(
    async (next: ProfileVisibility) => {
      if (!profilePhotoService) return;
      setBusy(true);
      setError(null);
      try {
        await profilePhotoService.setVisibility(next);
        setVisibilityState(next);
      } catch {
        setError(t("profilePhoto.uploadFailed"));
      } finally {
        setBusy(false);
      }
    },
    [profilePhotoService],
  );

  const setShareName = useCallback(
    async (enabled: boolean) => {
      if (!profilePhotoService) return;
      setBusy(true);
      setError(null);
      try {
        await profilePhotoService.setShareName(enabled);
        setShareNameState(enabled);
      } catch {
        setError(t("profilePhoto.uploadFailed"));
      } finally {
        setBusy(false);
      }
    },
    [profilePhotoService],
  );

  return {
    photoUri,
    visibility,
    shareName,
    busy,
    error,
    pickFromGallery,
    takePhoto,
    removePhoto,
    setVisibility,
    setShareName,
    refresh,
  };
}

export interface PeerProfileState {
  fullPhotoUri: string | null;
  previewUri: string | null;
  displayName: string | null;
}

export function usePeerProfile(
  userId: string | null | undefined,
  opts?: { previewOnly?: boolean },
): PeerProfileState {
  const { profilePhotoService } = useAppServices();
  const previewOnly = opts?.previewOnly === true;
  const [state, setState] = useState<PeerProfileState>({
    fullPhotoUri: null,
    previewUri: null,
    displayName: null,
  });

  useEffect(() => {
    if (!userId || !profilePhotoService) return;
    let alive = true;
    const load = async () => {
      try {
        const resolved = await profilePhotoService.resolvePeerProfile(userId);
        if (!alive) return;
        setState({
          fullPhotoUri: previewOnly ? null : bytesToJpegDataUri(resolved.fullPhotoBytes),
          previewUri: bytesToJpegDataUri(resolved.previewBytes),
          displayName: resolved.displayName,
        });
      } catch {
        // Ignore transient lock/read errors.
      }
    };
    void load();
    const unsub = profilePhotoService.subscribe?.(() => {
      void load();
    });
    return () => {
      alive = false;
      unsub?.();
    };
  }, [userId, previewOnly, profilePhotoService]);

  if (!userId || !profilePhotoService) {
    return { fullPhotoUri: null, previewUri: null, displayName: null };
  }
  return state;
}
