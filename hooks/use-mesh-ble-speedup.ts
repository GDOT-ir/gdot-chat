/**
 * Round 8 — Shared hook for ChatRoom (1:1) and GroupRoom (groups) that checks
 * whether a media send would go over an unpaired BLE-only link and, if so,
 * opens BleMediaSpeedupModal before proceeding.
 */
import { useCallback, useRef, useState } from "react";

import { useAppServices } from "@/lib/services/app-services-context";

export function useMeshBleSpeedup(peerId?: string) {
  const { meshRelayService } = useAppServices();
  const [visible, setVisible] = useState(false);
  const [pairing, setPairing] = useState(false);
  const [promptPeerId, setPromptPeerId] = useState<string | undefined>(undefined);
  const [peerLabel, setPeerLabel] = useState<string | undefined>(undefined);
  const pendingActionRef = useRef<(() => void | Promise<void>) | null>(null);

  const runOrPrompt = useCallback(
    (action: () => void | Promise<void>) => {
      const check = meshRelayService?.checkBleMediaSpeedup(peerId);
      if (check?.shouldPrompt && check.peerId) {
        pendingActionRef.current = action;
        setPromptPeerId(check.peerId);
        setPeerLabel(check.peer?.displayHint);
        setVisible(true);
        return;
      }
      void action();
    },
    [meshRelayService, peerId],
  );

  const onPairAndUpgrade = useCallback(async () => {
    const action = pendingActionRef.current;
    pendingActionRef.current = null;
    if (meshRelayService && promptPeerId) {
      setPairing(true);
      try {
        await meshRelayService.upgradePeerToClassicBt(promptPeerId);
      } catch {
        // Pairing cancelled or failed — still proceed over BLE seamlessly
      } finally {
        setPairing(false);
      }
    }
    setVisible(false);
    if (action) await action();
  }, [meshRelayService, promptPeerId]);

  const onContinueBle = useCallback(() => {
    const action = pendingActionRef.current;
    pendingActionRef.current = null;
    setVisible(false);
    if (action) void action();
  }, []);

  return {
    visible,
    pairing,
    peerLabel,
    runOrPrompt,
    onPairAndUpgrade,
    onContinueBle,
  };
}

