import { describe, expect, it, vi } from "vitest";
import {
  ALL_DESTINATIONS,
  deliverBackup,
  INTRANET_LOCAL_BACKUP_ONLY_TOGGLE_ID,
  INTRANET_LOCAL_ONLY_REASON,
  makeDynamicDestinationPolicy,
} from "./backup-destinations";
import { mergeToggles, SECURITY_TOGGLES } from "./backup-service";

describe("Intranet / local-only backup destination policy", () => {
  it("allows both share and local_save when local-only mode is off", () => {
    let localOnly = false;
    const policy = makeDynamicDestinationPolicy(() => localOnly);

    expect(policy.allowedDestinations()).toEqual([...ALL_DESTINATIONS]);
    expect(policy.check("share")).toEqual({ ok: true });
    expect(policy.check("local_save")).toEqual({ ok: true });

    // Flipping the toggle updates policy dynamically.
    localOnly = true;
    expect(policy.allowedDestinations()).toEqual(["local_save"]);
    expect(policy.check("share")).toEqual({ ok: false, reason: INTRANET_LOCAL_ONLY_REASON });
    expect(policy.check("local_save")).toEqual({ ok: true });
  });

  it("deliverBackup refuses share and deletes the temp file when local-only mode is active", async () => {
    const policy = makeDynamicDestinationPolicy(() => true);
    const io = {
      share: vi.fn(async () => undefined),
      saveLocal: vi.fn(async (uri: string) => "local://" + uri),
      deleteFile: vi.fn(async () => undefined),
    };

    await expect(
      deliverBackup("share", { uri: "file:///tmp/b.gdotbackup", name: "b.gdotbackup" }, io, policy),
    ).rejects.toThrow(INTRANET_LOCAL_ONLY_REASON);

    expect(io.share).not.toHaveBeenCalled();
    expect(io.deleteFile).toHaveBeenCalledWith("file:///tmp/b.gdotbackup");

    const saved = await deliverBackup(
      "local_save",
      { uri: "file:///tmp/b2.gdotbackup", name: "b2.gdotbackup" },
      io,
      policy,
    );
    expect(saved).toEqual({ kind: "local_save", uri: "local://file:///tmp/b2.gdotbackup" });
    expect(io.saveLocal).toHaveBeenCalledTimes(1);
  });

  it("treats intranet-local-backup-only as a security toggle that backup restore never turns off", () => {
    expect(SECURITY_TOGGLES).toContain(INTRANET_LOCAL_BACKUP_ONLY_TOGGLE_ID);
    const merged = mergeToggles(
      { [INTRANET_LOCAL_BACKUP_ONLY_TOGGLE_ID]: true, "fast-mode": false },
      { [INTRANET_LOCAL_BACKUP_ONLY_TOGGLE_ID]: false, "fast-mode": true },
    );
    expect(merged[INTRANET_LOCAL_BACKUP_ONLY_TOGGLE_ID]).toBe(true);
    expect(merged["fast-mode"]).toBe(true);
  });
});
