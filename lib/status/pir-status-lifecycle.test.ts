import { describe, expect, it, vi } from "vitest";
import { runLockShutdown } from "@/lib/session/lock-shutdown";
import { PirStatusControllerState } from "./pir-status-scheduler";
import {
  createProfilePhotoStatusKeyProvider,
  PirStatusLifecycleController,
  type SimpleAppState,
} from "./pir-status-lifecycle";

function makeActiveState(): PirStatusControllerState {
  const state = new PirStatusControllerState();
  state.setFeatureEnabled(true);
  state.setVisibility("contacts");
  state.setScreenVisible(true);
  return state;
}

describe("PirStatusLifecycleController", () => {
  it("pauses on background, publishes offline best-effort, and resumes on active", async () => {
    const state = makeActiveState();
    const onPublishOffline = vi.fn(async () => {});
    const lifecycle = new PirStatusLifecycleController(state, { onPublishOffline });

    let listener: ((s: SimpleAppState) => void) | null = null;
    const remove = vi.fn();
    lifecycle.attachAppState((cb) => {
      listener = cb;
      return { remove };
    });

    expect(lifecycle.canPoll()).toBe(true);
    listener!("background");
    await Promise.resolve();
    expect(lifecycle.isBackgrounded()).toBe(true);
    expect(lifecycle.canPoll()).toBe(false);
    expect(onPublishOffline).toHaveBeenCalledTimes(1);

    await lifecycle.handleAppStateChange("active");
    expect(lifecycle.isBackgrounded()).toBe(false);
    expect(lifecycle.canPoll()).toBe(true);

    lifecycle.detachAppState();
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it("clears in-memory cache on lock and integrates with runLockShutdown", async () => {
    const state = makeActiveState();
    state.recordObservedStatus({ contactId: "u1", online: true, lastActiveBucketUnixS: 1700000100, fetchedAtMs: 1000 });
    const lifecycle = new PirStatusLifecycleController(state);

    const order: string[] = [];
    await runLockShutdown(lifecycle.wrapLockShutdown({
      preClose: async () => { order.push("preClose"); },
      stopSync: async () => { order.push("stopSync"); },
      closeDb: async () => { order.push("closeDb"); },
    }));

    expect(lifecycle.isLocked()).toBe(true);
    expect(lifecycle.canPoll()).toBe(false);
    expect(state.getLiveStatus("u1")).toBeNull();
    expect(order).toEqual(["preClose", "stopSync", "closeDb"]);

    lifecycle.onUnlock();
    expect(lifecycle.canPoll()).toBe(true);
  });

  it("disables controller, clears cache, and wipes server slot best-effort on duress", async () => {
    const state = makeActiveState();
    state.recordObservedStatus({ contactId: "u2", online: false, lastActiveBucketUnixS: 1700000100, fetchedAtMs: 1000 });
    const onDeleteOwnSlot = vi.fn(async () => { throw new Error("offline"); });
    const lifecycle = new PirStatusLifecycleController(state, { onDeleteOwnSlot });

    await expect(lifecycle.onDuressWipe()).resolves.toBeUndefined();
    expect(state.canPollNow()).toBe(false);
    expect(state.getLiveStatus("u2")).toBeNull();
    expect(onDeleteOwnSlot).toHaveBeenCalledTimes(1);
  });

  it("reads real 32-byte profile keys from IProfilePhotoStore and falls back when absent", async () => {
    const ownKey = new Uint8Array(32).fill(0xab);
    const peerKey = new Uint8Array(32).fill(0xcd);
    const provider = createProfilePhotoStatusKeyProvider({
      getOwn: async () => ({ profileKey: ownKey } as never),
      getPeer: async (id) => (id === "alice" ? ({ profileKey: peerKey } as never) : null),
    });

    expect(await provider.getOwnProfileKey()).toEqual(ownKey);
    expect(await provider.getContactProfileKey("alice")).toEqual(peerKey);
    expect(await provider.getContactProfileKey("bob")).toBeNull();
  });
});
