import { afterEach, describe, expect, it, vi } from "vitest";

import { createRegistrationProgress, REGISTRATION_STAGE_LABELS } from "./registration-progress";

afterEach(() => vi.restoreAllMocks());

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
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    expect(await createRegistrationProgress().time("open-db", async () => 1)).toBe(1);
    expect(log).not.toHaveBeenCalled();
  });

  it("dev timing logs contain only the step, outcome and duration", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const secret = `secret-${crypto.randomUUID()}`;
    const progress = createRegistrationProgress(undefined, true);
    await progress.time("create-kek", async () => secret);
    await expect(progress.time("login", async () => { throw new Error(secret); })).rejects.toThrow(secret);
    expect(log.mock.calls.map((c) => c.join(" "))).toEqual([
      expect.stringMatching(/^\[signup-timing\] create-kek ok \d+ms$/),
      expect.stringMatching(/^\[signup-timing\] login failed \d+ms$/),
    ]);
  });
});
