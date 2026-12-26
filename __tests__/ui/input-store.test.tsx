/** GC-15: the composer's record mode (default video) and one-time hint flag are persisted app-wide. */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { waitFor } from "@testing-library/react-native";

import { DEFAULT_RECORD_MODE, useInputStore } from "@/stores/input-store";

describe("input store (composer preferences)", () => {
  it("defaults to video; toggle switches video ⇄ voice and marks the hint seen", () => {
    expect(DEFAULT_RECORD_MODE).toBe("video");
    expect(useInputStore.getState().recordMode).toBe("video");
    expect(useInputStore.getState().recordHintSeen).toBe(false);
    expect(useInputStore.getState().toggleRecordMode()).toBe("voice");
    expect(useInputStore.getState().recordHintSeen).toBe(true);
    expect(useInputStore.getState().toggleRecordMode()).toBe("video");
  });

  it("persists only the mode and the hint flag", async () => {
    useInputStore.getState().setFocusedChat(`chat-${Math.random()}`);
    useInputStore.getState().setRecordMode("voice");
    useInputStore.getState().markRecordHintSeen();
    await waitFor(async () => {
      const raw = await AsyncStorage.getItem("gdot.prefs.composer_v1");
      expect(raw).not.toBeNull();
      expect(JSON.parse(raw!).state).toEqual({ recordMode: "voice", recordHintSeen: true });
    });
  });

  it("restores a saved choice on rehydrate", async () => {
    await AsyncStorage.setItem("gdot.prefs.composer_v1", JSON.stringify({ state: { recordMode: "voice", recordHintSeen: true }, version: 0 }));
    await useInputStore.persist.rehydrate();
    expect(useInputStore.getState().recordMode).toBe("voice");
    expect(useInputStore.getState().recordHintSeen).toBe(true);
  });
});
