import { describe, expect, it } from "vitest";
import {
  VoiceCaptureSession,
  type VoiceRecorderAdapter,
} from "@/lib/media/voice-capture";

function mockRecorder(opts?: {
  uri?: string | null;
  failPrepare?: boolean;
}): VoiceRecorderAdapter & { _recording: boolean } {
  const state = {
    _recording: false,
    isRecording: false,
    uri: (opts?.uri ?? null) as string | null,
    prepareToRecordAsync: async () => {
      if (opts?.failPrepare) throw new Error("prepare failed");
    },
    record: async () => {
      state._recording = true;
      state.isRecording = true;
      state.uri = opts?.uri ?? "file:///voice.m4a";
    },
    stop: async () => {
      state._recording = false;
      state.isRecording = false;
    },
  };
  return state;
}

describe("VoiceCaptureSession", () => {
  it("starts, finishes with uri when above min duration (injected clock)", async () => {
    let now = 1_000_000;
    const recorder = mockRecorder({ uri: "file:///rec.m4a" });
    const session = new VoiceCaptureSession(() => recorder, () => now, 1000);
    const perms = {
      request: async () => ({ granted: true }),
      setAudioMode: async () => undefined,
    };
    const start = await session.start(perms);
    expect(start).toEqual({ ok: true });
    expect(session.isLive).toBe(true);
    now += 1500;
    const result = await session.finish();
    expect(result).toEqual({ uri: "file:///rec.m4a", durationMs: 1500 });
    expect(session.isLive).toBe(false);
  });

  it("returns null when recording is too short", async () => {
    let now = 5_000;
    const recorder = mockRecorder();
    const session = new VoiceCaptureSession(() => recorder, () => now, 1000);
    await session.start({
      request: async () => ({ granted: true }),
      setAudioMode: async () => undefined,
    });
    now += 200;
    expect(await session.finish()).toBeNull();
  });

  it("fails when mic permission denied", async () => {
    const recorder = mockRecorder();
    const session = new VoiceCaptureSession(() => recorder, () => 0);
    const res = await session.start({
      request: async () => ({ granted: false }),
      setAudioMode: async () => undefined,
    });
    expect(res).toEqual({
      ok: false,
      error: "Microphone permission is required for voice messages.",
    });
  });

  it("discard stops live recording", async () => {
    const recorder = mockRecorder();
    const session = new VoiceCaptureSession(() => recorder, () => 10);
    await session.start({
      request: async () => ({ granted: true }),
      setAudioMode: async () => undefined,
    });
    expect(session.isLive).toBe(true);
    await session.discard();
    expect(session.isLive).toBe(false);
    expect(recorder.isRecording).toBe(false);
  });

  it("cancelPending aborts an in-flight start", async () => {
    const recorder = mockRecorder();
    const session = new VoiceCaptureSession(() => recorder, () => 0);
    let resolvePerms!: (v: { granted: boolean }) => void;
    const startPromise = session.start({
      request: () =>
        new Promise((resolve) => {
          resolvePerms = resolve;
        }),
      setAudioMode: async () => undefined,
    });
    session.cancelPending();
    resolvePerms({ granted: true });
    const res = await startPromise;
    expect(res).toEqual({ ok: false, error: "cancelled" });
    expect(session.isLive).toBe(false);
  });
});

describe("VoiceCaptureSession permissions (no needless OS prompt)", () => {
  function perms(over: {
    status?: () => Promise<{ granted: boolean }>;
    grantOnRequest?: boolean;
  }) {
    const calls = { status: 0, request: 0 };
    return {
      calls,
      perms: {
        ...(over.status
          ? {
              getStatus: async () => {
                calls.status++;
                return over.status!();
              },
            }
          : {}),
        request: async () => {
          calls.request++;
          return { granted: over.grantOnRequest ?? true };
        },
        setAudioMode: async () => undefined,
      },
    };
  }

  it("already granted: records and never opens the OS request", async () => {
    const recorder = mockRecorder({ uri: "file:///ok.m4a" });
    const session = new VoiceCaptureSession(() => recorder, () => 0);
    const p = perms({ status: async () => ({ granted: true }) });
    expect(await session.start(p.perms)).toEqual({ ok: true });
    expect(p.calls).toEqual({ status: 1, request: 0 });
    expect(session.isLive).toBe(true);
  });

  it("not granted: asks exactly once and records when the user grants", async () => {
    const recorder = mockRecorder();
    const session = new VoiceCaptureSession(() => recorder, () => 0);
    const p = perms({ status: async () => ({ granted: false }), grantOnRequest: true });
    expect(await session.start(p.perms)).toEqual({ ok: true });
    expect(p.calls).toEqual({ status: 1, request: 1 });
  });

  it("not granted and denied: no recording, no recorder call", async () => {
    const recorder = mockRecorder();
    let prepared = false;
    recorder.prepareToRecordAsync = async () => void (prepared = true);
    const session = new VoiceCaptureSession(() => recorder, () => 0);
    const p = perms({ status: async () => ({ granted: false }), grantOnRequest: false });
    const res = await session.start(p.perms);
    expect(res).toEqual({ ok: false, error: "Microphone permission is required for voice messages." });
    expect(p.calls).toEqual({ status: 1, request: 1 });
    expect(prepared).toBe(false);
    expect(session.isLive).toBe(false);
  });

  it("status check throws: fails safe by asking explicitly; records only if that is granted", async () => {
    const boom = async (): Promise<{ granted: boolean }> => {
      throw new Error("status unavailable");
    };
    const granted = perms({ status: boom, grantOnRequest: true });
    const s1 = new VoiceCaptureSession(() => mockRecorder(), () => 0);
    expect(await s1.start(granted.perms)).toEqual({ ok: true });
    expect(granted.calls).toEqual({ status: 1, request: 1 });

    const denied = perms({ status: boom, grantOnRequest: false });
    const s2 = new VoiceCaptureSession(() => mockRecorder(), () => 0);
    expect((await s2.start(denied.perms)).ok).toBe(false);
    expect(s2.isLive).toBe(false);
  });

  it("without getStatus the old behaviour is kept (request is the only check)", async () => {
    const session = new VoiceCaptureSession(() => mockRecorder(), () => 0);
    const p = perms({});
    expect(await session.start(p.perms)).toEqual({ ok: true });
    expect(p.calls).toEqual({ status: 0, request: 1 });
  });
});
