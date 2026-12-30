import { afterEach, describe, expect, it, vi } from "vitest";

import { createRegistrationProgress, REGISTRATION_STAGE_LABELS } from "./registration-progress";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("registration progress", () => {
  it("keeps the original label for the first stage", () => {
    expect(REGISTRATION_STAGE_LABELS["securing-pin"]).toBe("Securing your PIN…");
  });

  it("deduplicates repeated stages", () => {
    const seen: string[] = [];
    const progress = createRegistrationProgress((s) => seen.push(s));
    progress.stage("creating-keys");
    progress.stage("creating-keys");
    expect(seen).toEqual(["creating-keys"]);
  });

  it("logs nothing outside dev builds", async () => {
    vi.stubGlobal("__DEV__", false);
    vi.stubEnv("EXPO_PUBLIC_SIGNUP_TIMING", "");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const progress = createRegistrationProgress();
    expect(await progress.time("open-db", async () => 1)).toBe(1);
    progress.finish();
    expect(log).not.toHaveBeenCalled();
  });

  it.each(["0", "false", "yes"])("does not enable release timing logs for flag value %s", async (value) => {
    vi.stubGlobal("__DEV__", false);
    vi.stubEnv("EXPO_PUBLIC_SIGNUP_TIMING", value);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await createRegistrationProgress().time("login", async () => undefined);
    expect(log).not.toHaveBeenCalled();
  });

  it("emits no console logs in release builds even when EXPO_PUBLIC_SIGNUP_TIMING=1", async () => {
    vi.stubGlobal("__DEV__", false);
    vi.stubEnv("EXPO_PUBLIC_SIGNUP_TIMING", "1");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const progress = createRegistrationProgress();
    await progress.time("prepare-device", async () => "ok");
    progress.finish();
    expect(log).not.toHaveBeenCalled();
  });

  it("keeps timing logs enabled in dev builds by default", async () => {
    vi.stubGlobal("__DEV__", true);
    vi.stubEnv("EXPO_PUBLIC_SIGNUP_TIMING", "");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await createRegistrationProgress().time("open-db", async () => undefined);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("dev timing logs contain only the step, outcome and duration", async () => {
    vi.stubGlobal("__DEV__", true);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const secret = "secret-" + crypto.randomUUID();
    const progress = createRegistrationProgress(undefined, true);
    await progress.time("create-kek", async () => secret);
    await expect(progress.time("login", async () => { throw new Error(secret); })).rejects.toThrow(secret);
    expect(log.mock.calls.map((c) => c.join(" "))).toEqual([
      expect.stringMatching(/^\[signup-timing\] create-kek ok \d+ms$/),
      expect.stringMatching(/^\[signup-timing\] login failed \d+ms$/),
    ]);
  });
});
