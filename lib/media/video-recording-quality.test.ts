import { describe, expect, it } from "vitest";

import {
  DEFAULT_VIDEO_RECORDING_QUALITY,
  VIDEO_RECORDING_QUALITIES,
  videoRecordingProfile,
} from "@/lib/media/video-recording-quality";
import { useMediaStore } from "@/stores/media-store";

describe("video message recording quality", () => {
  it("offers Original, HD and Standard, and defaults to HD", () => {
    expect([...VIDEO_RECORDING_QUALITIES]).toEqual(["original", "hd", "standard"]);
    expect(DEFAULT_VIDEO_RECORDING_QUALITY).toBe("hd");
    expect(useMediaStore.getState().videoRecordingQuality).toBe("hd");
  });

  it("Original records at the highest quality with NO bitrate cap and no forced codec", () => {
    const p = videoRecordingProfile("original");
    expect(p.videoQuality).toBe("2160p");
    expect(p.videoBitrate).toBeUndefined();
    expect(p.codec).toBeUndefined();
    expect("videoBitrate" in p).toBe(false);
  });

  it("HD and Standard cap the bitrate", () => {
    expect(videoRecordingProfile("hd")).toEqual({ videoQuality: "1080p", videoBitrate: 2_500_000, codec: "avc1" });
    expect(videoRecordingProfile("standard")).toEqual({ videoQuality: "480p", videoBitrate: 1_000_000, codec: "avc1" });
  });

  it("unknown or missing stored values fall back to the default", () => {
    expect(videoRecordingProfile(undefined)).toEqual(videoRecordingProfile("hd"));
    expect(videoRecordingProfile("ultra")).toEqual(videoRecordingProfile("hd"));
  });

  it("the store accepts and keeps Original", () => {
    useMediaStore.getState().setVideoRecordingQuality("original");
    expect(useMediaStore.getState().videoRecordingQuality).toBe("original");
    useMediaStore.getState().setVideoRecordingQuality("hd");
  });

  it("the recorder passes the profile to CameraView and recordAsync", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync("components/video-message.tsx", "utf8");
    expect(src).toContain("videoQuality={recordingProfile.videoQuality}");
    expect(src).toContain("videoBitrate={recordingProfile.videoBitrate}");
    expect(src).toContain("recordingProfile.codec ? { codec: recordingProfile.codec }");
  });
});
