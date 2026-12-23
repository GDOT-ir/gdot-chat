/**
 * VideoMessage.ensurePermissions: the camera / microphone OS dialogs send the app to the
 * background, so they open only when the permission is really missing (re-read from the OS, not
 * the possibly-null hook value) and each one runs inside the bounded app-lock exemption.
 * Own fake camera module and exemption spy per test; no shared state.
 */
import React, { createRef } from "react";
import { act, render } from "@testing-library/react-native";

import { VideoMessage, type VideoMessageHandle } from "@/components/video-message";

jest.mock("@/components/video-message", () => jest.requireActual("@/components/video-message"));
jest.mock("@/lib/session/external-activity-lock-exemption", () => ({
  withExternalActivityLockExemption: jest.fn(async (fn: () => unknown) => fn()),
}));
jest.mock("expo-camera", () => {
  const React = require("react");
  const api: {
    cam: { current: { granted: boolean } };
    mic: { current: { granted: boolean } };
    getCam: jest.Mock;
    getMic: jest.Mock;
    reqCam: jest.Mock;
    reqMic: jest.Mock;
  } = {
    cam: { current: { granted: false } as { granted: boolean } },
    mic: { current: { granted: false } as { granted: boolean } },
    getCam: jest.fn(async () => api.cam.current),
    getMic: jest.fn(async () => api.mic.current),
    reqCam: jest.fn(async () => api.cam.current),
    reqMic: jest.fn(async () => api.mic.current),
  };
  return {
    __api: api,
    CameraView: (p: Record<string, unknown>) => React.createElement("CameraView", p),
    Camera: { getCameraPermissionsAsync: () => api.getCam(), getMicrophonePermissionsAsync: () => api.getMic() },
    // The hook value is null while it loads - exactly the case that used to trigger a needless prompt.
    useCameraPermissions: () => [null, api.reqCam],
    useMicrophonePermissions: () => [null, api.reqMic],
  };
});

const cam = jest.requireMock("expo-camera").__api as {
  cam: { current: { granted: boolean } };
  mic: { current: { granted: boolean } };
  getCam: jest.Mock;
  getMic: jest.Mock;
  reqCam: jest.Mock;
  reqMic: jest.Mock;
};
const exemption = jest.requireMock("@/lib/session/external-activity-lock-exemption") as {
  withExternalActivityLockExemption: jest.Mock;
};

async function ensure(): Promise<boolean> {
  const ref = createRef<VideoMessageHandle>();
  await render(<VideoMessage ref={ref} active={false} />);
  let ok = false;
  await act(async () => {
    ok = await ref.current!.ensurePermissions();
  });
  return ok;
}

beforeEach(() => {
  cam.cam.current = { granted: false };
  cam.mic.current = { granted: false };
  exemption.withExternalActivityLockExemption.mockClear();
});

describe("VideoMessage.ensurePermissions", () => {
  it("both already granted: no OS dialog, no exemption", async () => {
    cam.cam.current = { granted: true };
    cam.mic.current = { granted: true };
    expect(await ensure()).toBe(true);
    expect(cam.reqCam).not.toHaveBeenCalled();
    expect(cam.reqMic).not.toHaveBeenCalled();
    expect(exemption.withExternalActivityLockExemption).not.toHaveBeenCalled();
  });

  it("camera missing: only the camera dialog opens, inside one exemption", async () => {
    cam.mic.current = { granted: true };
    cam.reqCam.mockImplementationOnce(async () => {
      cam.cam.current = { granted: true };
      return cam.cam.current;
    });
    expect(await ensure()).toBe(true);
    expect(cam.reqCam).toHaveBeenCalledTimes(1);
    expect(cam.reqMic).not.toHaveBeenCalled();
    expect(exemption.withExternalActivityLockExemption).toHaveBeenCalledTimes(1);
  });

  it("both missing: two dialogs, each in its own exemption (one round trip each)", async () => {
    cam.reqCam.mockImplementationOnce(async () => ({ granted: true }));
    cam.reqMic.mockImplementationOnce(async () => ({ granted: true }));
    expect(await ensure()).toBe(true);
    expect(cam.reqCam).toHaveBeenCalledTimes(1);
    expect(cam.reqMic).toHaveBeenCalledTimes(1);
    expect(exemption.withExternalActivityLockExemption).toHaveBeenCalledTimes(2);
  });

  it("a denied dialog means no recording (false)", async () => {
    cam.mic.current = { granted: true };
    cam.reqCam.mockImplementationOnce(async () => ({ granted: false }));
    expect(await ensure()).toBe(false);
    expect(exemption.withExternalActivityLockExemption).toHaveBeenCalledTimes(1);
  });

  it("reading the current state fails: falls back to the explicit request", async () => {
    cam.getCam.mockRejectedValueOnce(new Error("unavailable"));
    cam.mic.current = { granted: true };
    cam.reqCam.mockImplementationOnce(async () => ({ granted: true }));
    expect(await ensure()).toBe(true);
    expect(cam.reqCam).toHaveBeenCalledTimes(1);
  });
});
