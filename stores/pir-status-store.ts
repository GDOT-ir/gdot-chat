import { useMemo } from "react";
import { create } from "zustand";
import { useSettingsStore } from "@/stores/settings-store";
import {
  DEFAULT_STATUS_VISIBILITY,
  type LiveStatusEntry,
  type StatusVisibility,
} from "@/lib/status/pir-status-types";
import { PirStatusControllerState } from "@/lib/status/pir-status-scheduler";
import { PirStatusLifecycleController, type SimpleAppState } from "@/lib/status/pir-status-lifecycle";
import {
  formatContactStatusLabel,
  formatGroupOnlineLabel,
  type FormattedStatusBadge,
} from "@/lib/status/pir-status-format";

const controllerState = new PirStatusControllerState();
controllerState.setFeatureEnabled(true);
controllerState.setScreenVisible(true);
const lifecycleController = new PirStatusLifecycleController(controllerState);

export function getPirStatusRuntime(): {
  state: PirStatusControllerState;
  lifecycle: PirStatusLifecycleController;
} {
  return { state: controllerState, lifecycle: lifecycleController };
}

interface PirStatusStoreState {
  visibility: StatusVisibility;
  liveByContact: Record<string, LiveStatusEntry>;
  setVisibility: (next: StatusVisibility) => void;
  recordStatus: (entry: LiveStatusEntry) => void;
  removeContactStatus: (contactId: string) => void;
  clearLive: () => void;
  handleLock: () => void;
  handleUnlock: () => void;
  handleAppState: (next: SimpleAppState) => void;
  handleDuressWipe: () => Promise<void>;
}

export const usePirStatusStore = create<PirStatusStoreState>((set) => ({
  visibility: DEFAULT_STATUS_VISIBILITY,
  liveByContact: {},
  setVisibility: (next) => {
    if (useSettingsStore.getState().onlineStatusVisibility !== next) {
      useSettingsStore.getState().setOnlineStatusVisibility(next);
    }
    controllerState.setVisibility(next);
    if (next === "nobody") {
      set({ visibility: next, liveByContact: {} });
    } else {
      set({ visibility: next });
    }
  },
  recordStatus: (entry) => {
    if (!lifecycleController.canPoll()) return;
    controllerState.recordObservedStatus(entry);
    set((s) => ({ liveByContact: { ...s.liveByContact, [entry.contactId]: entry } }));
  },
  removeContactStatus: (contactId) => {
    set((s) => {
      if (!(contactId in s.liveByContact)) return s;
      const next = { ...s.liveByContact };
      delete next[contactId];
      return { liveByContact: next };
    });
  },
  clearLive: () => {
    controllerState.clearLiveMemory();
    set({ liveByContact: {} });
  },
  handleLock: () => {
    lifecycleController.onLock();
    set({ liveByContact: {} });
  },
  handleUnlock: () => {
    lifecycleController.onUnlock();
  },
  handleAppState: (next) => {
    void lifecycleController.handleAppStateChange(next);
    if (next !== "active") {
      set({ liveByContact: {} });
    }
  },
  handleDuressWipe: async () => {
    await lifecycleController.onDuressWipe();
    set({ visibility: "nobody", liveByContact: {} });
  },
}));

export function usePirContactStatus(contactId: string | null | undefined): FormattedStatusBadge | null {
  const visibility = usePirStatusStore((s) => s.visibility);
  const entry = usePirStatusStore((s) => (contactId ? s.liveByContact[contactId] : undefined));
  return useMemo(() => {
    if (visibility === "nobody" || !entry) return null;
    return formatContactStatusLabel(entry);
  }, [visibility, entry]);
}

export function usePirGroupOnlineStatus(memberIds: readonly string[]): FormattedStatusBadge | null {
  const visibility = usePirStatusStore((s) => s.visibility);
  const liveByContact = usePirStatusStore((s) => s.liveByContact);
  return useMemo(() => {
    if (visibility === "nobody" || memberIds.length === 0) return null;
    return formatGroupOnlineLabel(memberIds, liveByContact);
  }, [visibility, memberIds, liveByContact]);
}
