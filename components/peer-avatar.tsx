import React, { memo } from "react";

import { ProfileAvatar, type AvatarFallbackAppearance } from "@/components/profile-avatar";
import { usePeerProfile } from "@/hooks/use-profile-photo";

export type PeerAvatarProps = {
  userId?: string | null;
  fallbackLabel: string;
  size?: number;
  previewOnly?: boolean;
  testID?: string;
  onPress?: () => void;
  fallbackAppearance?: AvatarFallbackAppearance;
  getInitials?: (label: string) => string;
};

function initialsFrom(label: string): string {
  const trimmed = label.trim();
  if (!trimmed) return "?";
  const parts = trimmed.split(/\s+/);
  if (parts.length >= 2) {
    return (parts[0]![0]! + parts[1]![0]!).toUpperCase();
  }
  return trimmed.slice(0, 2).toUpperCase();
}

/**
 * Renders a peer's encrypted profile photo (or blurred inline preview, or initials).
 * When `previewOnly` is true (e.g. message requests), only the inline preview or
 * initials are rendered and full-photo bytes are never displayed.
 */
export const PeerAvatar = memo(function PeerAvatar({
  userId,
  fallbackLabel,
  size = 40,
  previewOnly = false,
  testID,
  onPress,
  fallbackAppearance,
  getInitials = initialsFrom,
}: PeerAvatarProps) {
  const peer = usePeerProfile(userId, { previewOnly });
  const label = peer.displayName || fallbackLabel;
  return (
    <ProfileAvatar
      testID={testID}
      size={size}
      initials={getInitials(label)}
      photoUri={previewOnly ? null : peer.fullPhotoUri}
      previewUri={peer.previewUri}
      onPress={onPress}
      fallbackAppearance={fallbackAppearance}
    />
  );
});
