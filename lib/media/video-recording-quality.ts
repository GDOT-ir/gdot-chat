/**
 * Video message recording quality (Settings -> Data -> Voice and video messages).
 *
 * expo-camera 58 records at 1080p by default with the device's default bitrate. A 3-second video
 * message came out at about 6.5 MB (about 17 Mbit/s), which made upload and download slow.
 *  - standard: 480p, bitrate capped at 1 Mbit/s
 *  - hd (default): 1080p, bitrate capped at 2.5 Mbit/s (about 1 MB for 3 seconds)
 *  - original: highest quality the camera offers (2160p, or the best available), NO bitrate cap
 */
import type { VideoRecordingQuality } from "@/stores/media-store";

export type CameraVideoQuality = "2160p" | "1080p" | "720p" | "480p" | "4:3";

export type VideoRecordingProfile = {
  videoQuality: CameraVideoQuality;
  /** Bits per second. Undefined means no cap: the camera's own default bitrate is used. */
  videoBitrate?: number;
  /**
   * iOS applies videoBitrate only when recordAsync is given a codec, so capped profiles record
   * H.264 explicitly. Original leaves the codec to the camera.
   */
  codec?: "avc1";
};

export const VIDEO_RECORDING_QUALITIES: readonly VideoRecordingQuality[] = ["original", "hd", "standard"];

export const DEFAULT_VIDEO_RECORDING_QUALITY: VideoRecordingQuality = "hd";

export const VIDEO_RECORDING_QUALITY_LABELS: Record<VideoRecordingQuality, { title: string; subtitle: string }> = {
  original: {
    title: "Original",
    subtitle: "Highest camera quality, no bitrate limit. Largest files, slowest to send and download.",
  },
  hd: {
    title: "HD",
    subtitle: "1080p, up to 2.5 Mbit/s. Sharp video messages with much smaller files.",
  },
  standard: {
    title: "Standard",
    subtitle: "480p, up to 1 Mbit/s. Smallest files, fastest on slow connections.",
  },
};

export function isVideoRecordingQuality(value: unknown): value is VideoRecordingQuality {
  return typeof value === "string" && (VIDEO_RECORDING_QUALITIES as readonly string[]).includes(value);
}

export function videoRecordingProfile(quality: unknown): VideoRecordingProfile {
  const q = isVideoRecordingQuality(quality) ? quality : DEFAULT_VIDEO_RECORDING_QUALITY;
  switch (q) {
    case "original":
      return { videoQuality: "2160p" };
    case "standard":
      return { videoQuality: "480p", videoBitrate: 1_000_000, codec: "avc1" };
    case "hd":
    default:
      return { videoQuality: "1080p", videoBitrate: 2_500_000, codec: "avc1" };
  }
}
