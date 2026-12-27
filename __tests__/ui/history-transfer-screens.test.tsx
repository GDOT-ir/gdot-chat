/**
 * Phase 3 round 1b screens — copying the chat history between two phones of one account:
 * Devices (entry points on both phones, the running / paused banner), the NEW phone's QR screen
 * and the OLD phone's scan → media choice → PIN → progress flow. The transfer service is a
 * stand-in with the real zustand UI store (its crypto and relay work is covered by the vitest
 * unit + server E2E suites); routing, inputs, choices and hand-offs are real. Fresh ids per test.
 */
import React from "react";
import { Alert } from "react-native";
import { act, fireEvent, screen, userEvent, waitFor } from "@testing-library/react-native";

import DevicesScreen from "@/app/devices";
import HistoryTransferScreen, { formatBytes, progressText } from "@/app/history-transfer";
import type { OwnDeviceView } from "@/lib/identity/device-link-service";
import { mockAppServices, mockDeviceLinkService, mockHistoryTransfer, randomId, renderWithServices } from "./helpers";

// The crypto + network flows Devices imports are not exercised here (covered elsewhere).
jest.mock("@/lib/auth/link-flows", () => ({ approverDepsFromServices: jest.fn(), renameDeviceFromServices: jest.fn(), revokeDeviceFromServices: jest.fn(), rotateUskFromServices: jest.fn() }));
jest.mock("@/lib/identity/device-linking", () => ({ checkCosignRequest: jest.fn(), cosignLink: jest.fn(), vetoDevice: jest.fn() }));
jest.mock("@/lib/identity/identity-rotation-flow", () => ({ rotateIdentityKeyWithServices: jest.fn() }));

// No NavigationContainer in screen tests: a stand-in navigation whose prevented removals the
// tests can trigger by hand (the real guard is react-navigation's usePreventRemove).
const mockNav = {
  prevented: false,
  cb: null as null | ((o: { data: { action: unknown } }) => void),
  dispatch: jest.fn(),
};
jest.mock("expo-router", () => {
  // Same stand-ins as __tests__/ui/setup.ts, plus this file's navigation overrides below.
  const router = { push: jest.fn(), replace: jest.fn(), back: jest.fn(), canGoBack: jest.fn(() => true) };
  return {
    useRouter: () => router,
    useLocalSearchParams: jest.fn(() => ({})),
    usePathname: jest.fn(() => "/"),
    useSegments: jest.fn(() => []),
    Stack: { Screen: () => null },
    router,
    useNavigation: () => ({ dispatch: mockNav.dispatch, addListener: jest.fn(() => jest.fn()), isFocused: () => true }),
    useFocusEffect: (cb: () => void | (() => void)) => {
      const React = require("react");
      React.useEffect(() => {
        const cleanup = cb();
        return typeof cleanup === "function" ? cleanup : undefined;
      }, [cb]);
    },
    usePreventRemove: (prevent: boolean, cb: (o: { data: { action: unknown } }) => void) => {
      mockNav.prevented = prevent;
      mockNav.cb = cb;
    },
  };
});
const mockKeepAwake = { activateKeepAwakeAsync: jest.fn(async (_t: string) => undefined), deactivateKeepAwake: jest.fn(async (_t: string) => undefined) };
jest.mock("expo-keep-awake", () => ({
  activateKeepAwakeAsync: (t: string) => mockKeepAwake.activateKeepAwakeAsync(t),
  deactivateKeepAwake: (t: string) => mockKeepAwake.deactivateKeepAwake(t),
}));
const mockLock = { unlocked: true };
jest.mock("@/lib/session/app-lock-store", () => ({
  appLockStore: {
    get isUnlocked() {
      return mockLock.unlocked;
    },
  },
}));

const expoRouter = jest.requireMock("expo-router") as {
  useRouter: () => { push: jest.Mock; back: jest.Mock };
  useLocalSearchParams: jest.Mock;
};
const router = expoRouter.useRouter();
let alertSpy: jest.SpyInstance;

async function pressAlertButton(text: string) {
  const buttons = alertSpy.mock.calls.at(-1)?.[2] as { text: string; onPress?: () => void }[] | undefined;
  const b = buttons?.find((x) => x.text === text);
  if (!b?.onPress) throw new Error("no alert button " + text);
  await act(() => b.onPress!());
}

function dev(over: Partial<OwnDeviceView> = {}): OwnDeviceView {
  return { deviceId: randomId("dev"), name: "Device " + randomId("n"), hwLevel: "STRONGBOX", state: "ACTIVE", activatesAt: null, isThisDevice: false, ...over } as OwnDeviceView;
}

function setup(opts: { me?: OwnDeviceView; others?: OwnDeviceView[]; history?: Parameters<typeof mockHistoryTransfer>[0]; params?: Record<string, string> } = {}) {
  const me = opts.me ?? dev({ isThisDevice: true, name: "This phone" });
  const others = opts.others ?? [dev({ name: "Old phone" })];
  const deviceLinkService = mockDeviceLinkService({ thisDevice: me, devices: [me, ...others] });
  const historyTransfer = mockHistoryTransfer(opts.history);
  const services = mockAppServices({ deviceLinkService, historyTransfer } as never);
  expoRouter.useLocalSearchParams.mockReturnValue(opts.params ?? {});
  return { me, others, services, historyTransfer };
}

beforeEach(() => {
  alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
  mockKeepAwake.activateKeepAwakeAsync.mockClear();
  mockKeepAwake.deactivateKeepAwake.mockClear();
  mockNav.dispatch.mockClear();
  mockLock.unlocked = true;
  router.push.mockClear();
  router.back.mockClear();
});
afterEach(() => {
  alertSpy.mockRestore();
  expoRouter.useLocalSearchParams.mockReturnValue({});
});

describe("Devices: chat history entry points", () => {
  it("an active phone with another active device offers both directions; a pending device gets no Send button", async () => {
    const other = dev({ name: "Tablet" });
    const pending = dev({ name: "Pending one", state: "PENDING", activatesAt: Date.now() + 3600_000 });
    const { services } = setup({ others: [other, pending] });
    const user = userEvent.setup();
    await renderWithServices(<DevicesScreen />, services);
    expect(screen.queryByTestId("history-send-" + pending.deviceId)).toBeNull();
    await user.press(screen.getByTestId("history-send-" + other.deviceId));
    expect(router.push).toHaveBeenLastCalledWith({ pathname: "/history-transfer", params: { mode: "send", device: other.deviceId } });
    await user.press(screen.getByTestId("devices-history-receive"));
    expect(router.push).toHaveBeenLastCalledWith({ pathname: "/history-transfer", params: { mode: "receive" } });
  });

  it("no entry points while this phone is pending or when it is the only active device", async () => {
    const me = dev({ isThisDevice: true, state: "PENDING", activatesAt: Date.now() + 3600_000 });
    const other = dev();
    const a = setup({ me, others: [other] });
    const view = await renderWithServices(<DevicesScreen />, a.services);
    expect(screen.queryByTestId("devices-history-receive")).toBeNull();
    expect(screen.queryByTestId("history-send-" + other.deviceId)).toBeNull();
    await view.unmount();
    const b = setup({ others: [dev({ state: "PENDING", activatesAt: Date.now() + 3600_000 })] });
    await renderWithServices(<DevicesScreen />, b.services);
    expect(screen.queryByTestId("devices-history-receive")).toBeNull();
  });

  it("a running transfer shows a banner that opens its progress; new transfers are disabled meanwhile", async () => {
    const other = dev();
    const { services } = setup({ others: [other], history: { phase: "sending", role: "source", peerDeviceId: other.deviceId } });
    const user = userEvent.setup();
    await renderWithServices(<DevicesScreen />, services);
    expect(screen.getByText("Copying chats to your other phone…")).toBeTruthy();
    expect(screen.getByTestId("history-send-" + other.deviceId)).toBeDisabled();
    await user.press(screen.getByTestId("devices-history-open"));
    expect(router.push).toHaveBeenLastCalledWith({ pathname: "/history-transfer", params: { mode: "send" } });
  });

  it("a paused transfer can be continued or stopped (after confirming) from Devices", async () => {
    const { services, historyTransfer } = setup({ history: { phase: "paused", role: "target" } });
    const user = userEvent.setup();
    await renderWithServices(<DevicesScreen />, services);
    expect(screen.getByText("Copying chats is paused")).toBeTruthy();
    await user.press(screen.getByTestId("devices-history-resume"));
    expect(historyTransfer.resume).toHaveBeenCalledTimes(1);
    await user.press(screen.getByTestId("devices-history-cancel"));
    expect(historyTransfer.cancel).not.toHaveBeenCalled();
    pressAlertButton("Stop");
    expect(historyTransfer.cancel).toHaveBeenCalledTimes(1);
  });
});

describe("new phone: show the QR, then receive", () => {
  it("opens a one-time QR with a countdown; 'Not now' wipes it and goes back", async () => {
    const { services, historyTransfer } = setup({ params: { mode: "receive" } });
    const qrText = "gdot-hist:v1:" + randomId("t");
    historyTransfer.startReceive.mockImplementation(async () => {
      historyTransfer.ui.setState({ phase: "showing_qr", role: "target", qrText, qrExpiresAt: Date.now() + 10 * 60_000 });
      return qrText;
    });
    const user = userEvent.setup();
    await renderWithServices(<HistoryTransferScreen />, services);
    await waitFor(() => expect(screen.getByTestId("history-qr")).toBeTruthy());
    expect(historyTransfer.startReceive).toHaveBeenCalledTimes(1);
    expect(screen.container.queryAll((i) => i.type === "QRCode")[0]?.props.value).toBe(qrText);
    expect(screen.getByTestId("history-qr-expiry").props.children).toMatch(/works once and expires in (10:00|9:5\d)/);
    await user.press(screen.getByTestId("history-close"));
    expect(historyTransfer.stopReceive).toHaveBeenCalled();
    expect(router.back).toHaveBeenCalled();
  });

  it("leaving the screen while the QR is shown wipes it", async () => {
    const { services, historyTransfer } = setup({ params: { mode: "receive" } });
    historyTransfer.startReceive.mockImplementation(async () => {
      historyTransfer.ui.setState({ phase: "showing_qr", role: "target", qrText: "gdot-hist:v1:x", qrExpiresAt: Date.now() + 60_000 });
      return "gdot-hist:v1:x";
    });
    historyTransfer.stopReceive.mockImplementation(() => historyTransfer.ui.setState({ phase: "idle", qrText: null }));
    const view = await renderWithServices(<HistoryTransferScreen />, services);
    await waitFor(() => expect(screen.getByTestId("history-qr")).toBeTruthy());
    await view.unmount();
    expect(historyTransfer.stopReceive).toHaveBeenCalledTimes(1);
  });

  it("shows why it cannot start (e.g. no other active device)", async () => {
    const { services, historyTransfer } = setup({ params: { mode: "receive" } });
    historyTransfer.startReceive.mockRejectedValue(new Error("You have no other active device to copy chats from."));
    await renderWithServices(<HistoryTransferScreen />, services);
    await waitFor(() => expect(screen.getByTestId("history-error").props.children).toBe("You have no other active device to copy chats from."));
  });

  it("an expired QR offers a new one", async () => {
    const { services, historyTransfer } = setup({ params: { mode: "receive" }, history: { phase: "showing_qr", role: "target", qrText: "gdot-hist:v1:old", qrExpiresAt: Date.now() - 1 } });
    const user = userEvent.setup();
    await renderWithServices(<HistoryTransferScreen />, services);
    expect(screen.queryByTestId("history-qr")).toBeNull();
    await user.press(screen.getByTestId("history-new-qr"));
    expect(historyTransfer.stopReceive).toHaveBeenCalled();
    expect(historyTransfer.startReceive).toHaveBeenCalled();
  });

  it("shows progress while receiving, then 'All chats copied'; Done dismisses and goes back", async () => {
    const other = dev({ name: "Old phone" });
    const { services, historyTransfer } = setup({ others: [other], params: { mode: "receive" }, history: { phase: "receiving", role: "target", peerDeviceId: other.deviceId, messages: 120, bytes: 3 * 1024 * 1024, estimateBytes: 6 * 1024 * 1024 } });
    const user = userEvent.setup();
    await renderWithServices(<HistoryTransferScreen />, services);
    expect(historyTransfer.startReceive).not.toHaveBeenCalled();
    expect(screen.getByText("Copying your chats from Old phone")).toBeTruthy();
    expect(screen.getByTestId("history-progress-text").props.children).toBe("Received 120 messages · 3.0 MB of about 6.0 MB");
    await act(() => historyTransfer.ui.setState({ phase: "done", messages: 240 }));
    expect(screen.getByTestId("history-done")).toBeTruthy();
    await user.press(screen.getByTestId("history-close"));
    expect(historyTransfer.dismiss).toHaveBeenCalled();
    expect(router.back).toHaveBeenCalled();
  });

  it("stopping on the new phone asks first, then cancels", async () => {
    const { services, historyTransfer } = setup({ params: { mode: "receive" }, history: { phase: "receiving", role: "target" } });
    const user = userEvent.setup();
    await renderWithServices(<HistoryTransferScreen />, services);
    await user.press(screen.getByTestId("history-cancel"));
    expect(alertSpy.mock.calls.at(-1)?.[0]).toBe("Stop copying chats?");
    expect((alertSpy.mock.calls.at(-1)?.[2] as { text: string }[]).map((b) => b.text)).toEqual(["Keep going", "Stop"]);
    expect(historyTransfer.cancel).not.toHaveBeenCalled();
    pressAlertButton("Stop");
    expect(historyTransfer.cancel).toHaveBeenCalledTimes(1);
  });
});

describe("old phone: scan, choose media, PIN, send", () => {
  it("paste the code → confirm screen → choose 'last 30 days' → PIN → sends with that choice", async () => {
    const target = dev({ name: "New tablet" });
    const { services, historyTransfer } = setup({ others: [target], params: { mode: "send", device: target.deviceId } });
    historyTransfer.inspectQr.mockResolvedValue({ transferId: randomId("t"), deviceId: target.deviceId });
    const user = userEvent.setup();
    await renderWithServices(<HistoryTransferScreen />, services);
    expect(screen.getByText("Scan the code on New tablet")).toBeTruthy();
    expect(screen.getByTestId("history-manual-continue")).toBeDisabled();
    await fireEvent.changeText(screen.getByTestId("history-manual-input"), "  gdot-hist:v1:abc  ");
    await user.press(screen.getByTestId("history-manual-continue"));
    await waitFor(() => expect(screen.getByText("Copy all your chats to “New tablet”?")).toBeTruthy());
    expect(historyTransfer.inspectQr).toHaveBeenCalledWith("gdot-hist:v1:abc");
    expect(screen.getByTestId("history-media-all").props.accessibilityState).toEqual({ selected: true });
    await user.press(screen.getByTestId("history-media-recent"));
    expect(screen.getByTestId("history-media-recent").props.accessibilityState).toEqual({ selected: true });
    expect(screen.getByTestId("history-send")).toBeDisabled();
    await fireEvent.changeText(screen.getByTestId("history-pin"), "4826");
    await user.press(screen.getByTestId("history-send"));
    await waitFor(() => expect(historyTransfer.approveSend).toHaveBeenCalledWith({ pin: "4826", mediaMode: "recent" }));
  });

  it("the camera scan works the same; 'previews only' can be chosen", async () => {
    const target = dev();
    const { services, historyTransfer } = setup({ others: [target], params: { mode: "send", device: target.deviceId } });
    historyTransfer.inspectQr.mockResolvedValue({ transferId: randomId("t"), deviceId: target.deviceId });
    const user = userEvent.setup();
    await renderWithServices(<HistoryTransferScreen />, services);
    await act(async () => {
      screen.getByTestId("history-camera").props.onBarcodeScanned({ data: "gdot-hist:v1:cam" });
    });
    await waitFor(() => expect(screen.getByTestId("history-pin")).toBeTruthy());
    await user.press(screen.getByTestId("history-media-previews"));
    await fireEvent.changeText(screen.getByTestId("history-pin"), "135790");
    await user.press(screen.getByTestId("history-send"));
    await waitFor(() => expect(historyTransfer.approveSend).toHaveBeenCalledWith({ pin: "135790", mediaMode: "previews" }));
  });

  it("a QR from a different device than the one chosen is refused and wiped", async () => {
    const chosen = dev({ name: "Chosen" });
    const { services, historyTransfer } = setup({ others: [chosen, dev()], params: { mode: "send", device: chosen.deviceId } });
    historyTransfer.inspectQr.mockResolvedValue({ transferId: randomId("t"), deviceId: randomId("other") });
    const user = userEvent.setup();
    await renderWithServices(<HistoryTransferScreen />, services);
    await fireEvent.changeText(screen.getByTestId("history-manual-input"), "gdot-hist:v1:zzz");
    await user.press(screen.getByTestId("history-manual-continue"));
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Can't use this code", "This QR code is from a different device, not “Chosen”."));
    expect(historyTransfer.discardScan).toHaveBeenCalled();
    expect(screen.queryByTestId("history-pin")).toBeNull();
  });

  it("an invalid code shows the service's reason", async () => {
    const { services, historyTransfer } = setup({ params: { mode: "send" } });
    historyTransfer.inspectQr.mockRejectedValue(new Error("That device is not an active device of your account."));
    const user = userEvent.setup();
    await renderWithServices(<HistoryTransferScreen />, services);
    await fireEvent.changeText(screen.getByTestId("history-manual-input"), "gdot-hist:v1:bad");
    await user.press(screen.getByTestId("history-manual-continue"));
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Can't use this code", "That device is not an active device of your account."));
  });

  it("a wrong PIN says so and clears the field; leaving without sending wipes the scan", async () => {
    const target = dev();
    const { services, historyTransfer } = setup({ others: [target], params: { mode: "send", device: target.deviceId } });
    historyTransfer.inspectQr.mockResolvedValue({ transferId: randomId("t"), deviceId: target.deviceId });
    historyTransfer.approveSend.mockRejectedValue(new Error("AUTH_FAILED"));
    const user = userEvent.setup();
    const view = await renderWithServices(<HistoryTransferScreen />, services);
    await fireEvent.changeText(screen.getByTestId("history-manual-input"), "gdot-hist:v1:x");
    await user.press(screen.getByTestId("history-manual-continue"));
    await waitFor(() => expect(screen.getByTestId("history-pin")).toBeTruthy());
    await fireEvent.changeText(screen.getByTestId("history-pin"), "0000");
    await user.press(screen.getByTestId("history-send"));
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Could not start", "Wrong PIN."));
    expect(screen.getByTestId("history-pin").props.value).toBe("");
    await view.unmount();
    expect(historyTransfer.discardScan).toHaveBeenCalled();
  });

  it("sender progress: waiting → sending → paused (Continue) → failed shows the reason", async () => {
    const target = dev({ name: "Tablet" });
    const { services, historyTransfer } = setup({ others: [target], params: { mode: "send" }, history: { phase: "waiting", role: "source", peerDeviceId: target.deviceId } });
    const user = userEvent.setup();
    await renderWithServices(<HistoryTransferScreen />, services);
    expect(screen.getByText("Waiting for Tablet")).toBeTruthy();
    await act(() => historyTransfer.ui.setState({ phase: "sending", messages: 10, bytes: 2048 }));
    expect(screen.getByTestId("history-progress-text").props.children).toBe("Sent 10 messages · 2 KB");
    await act(() => historyTransfer.ui.setState({ phase: "paused", error: "The other phone stopped answering." }));
    await user.press(screen.getByTestId("history-resume"));
    expect(historyTransfer.resume).toHaveBeenCalledTimes(1);
    await act(() => historyTransfer.ui.setState({ phase: "failed", error: "Not enough free space on the new phone." }));
    expect(screen.getByText("Copying failed")).toBeTruthy();
    expect(screen.getByText("Not enough free space on the new phone.")).toBeTruthy();
    expect(screen.queryByTestId("history-cancel")).toBeNull();
  });
});

describe("helpers", () => {
  it("formats sizes and progress lines", () => {
    expect(formatBytes(10)).toBe("1 KB");
    expect(formatBytes(1536 * 1024)).toBe("1.5 MB");
    expect(formatBytes(3 * 1024 ** 3)).toBe("3.00 GB");
    expect(progressText({ role: "target", messages: 0, bytes: 0, estimateBytes: 0 })).toBe("Received 0 messages · 1 KB");
  });
});

describe("keep the screen on while copying (follow-up)", () => {
  const flush = async () => await act(async () => void (await new Promise((r) => setTimeout(r, 0))));

  it("on while running and focused; off when paused, done, failed or cancelled; on again after Continue", async () => {
    const { services, historyTransfer } = setup({ params: { mode: "receive" }, history: { phase: "receiving", role: "target" } });
    const view = await renderWithServices(<HistoryTransferScreen />, services);
    await flush();
    expect(mockKeepAwake.activateKeepAwakeAsync).toHaveBeenCalledTimes(1);
    for (const phase of ["paused", "done", "failed", "cancelled"] as const) {
      await act(() => historyTransfer.ui.setState({ phase: "receiving" }));
      await flush();
      mockKeepAwake.deactivateKeepAwake.mockClear();
      await act(() => historyTransfer.ui.setState({ phase }));
      await flush();
      expect(mockKeepAwake.deactivateKeepAwake).toHaveBeenCalled();
      if (phase === "paused") {
        mockKeepAwake.activateKeepAwakeAsync.mockClear();
        await act(() => historyTransfer.ui.setState({ phase: "receiving" }));
        await flush();
        expect(mockKeepAwake.activateKeepAwakeAsync).toHaveBeenCalledTimes(1);
      }
    }
    await view.unmount();
  });

  it("never on while the QR is shown or nothing runs; released when the screen unmounts", async () => {
    const a = setup({ params: { mode: "receive" }, history: { phase: "showing_qr", role: "target", qrText: "gdot-hist:v1:q", qrExpiresAt: Date.now() + 60_000 } });
    const v1 = await renderWithServices(<HistoryTransferScreen />, a.services);
    await flush();
    expect(mockKeepAwake.activateKeepAwakeAsync).not.toHaveBeenCalled();
    await v1.unmount();

    const b = setup({ params: { mode: "send" }, history: { phase: "sending", role: "source" } });
    const v2 = await renderWithServices(<HistoryTransferScreen />, b.services);
    await flush();
    expect(mockKeepAwake.activateKeepAwakeAsync).toHaveBeenCalledTimes(1);
    mockKeepAwake.deactivateKeepAwake.mockClear();
    await v2.unmount();
    await flush();
    expect(mockKeepAwake.deactivateKeepAwake).toHaveBeenCalled();
  });

  it("the progress screen shows only progress, never chat content", async () => {
    const secret = "secret chat text " + randomId("m");
    const { services } = setup({ params: { mode: "receive" }, history: { phase: "receiving", role: "target", messages: 3, bytes: 4096 } });
    await renderWithServices(<HistoryTransferScreen />, services);
    expect(screen.getByTestId("history-progress")).toBeTruthy();
    expect(screen.queryByText(secret)).toBeNull();
    expect(screen.getByTestId("history-progress-text").props.children).toBe("Received 3 messages · 4 KB");
  });
});

describe("leaving the progress screen while copying needs the app PIN (follow-up)", () => {
  const leave = async () =>
    await act(() => {
      mockNav.cb!({ data: { action: { type: "GO_BACK" } } });
    });

  function withPin(services: ReturnType<typeof mockAppServices>, pin: string) {
    (services.kekManager as unknown as { confirmPin: jest.Mock }).confirmPin = jest.fn(async (p: string) => {
      if (p !== pin) throw new Error("AUTH_FAILED");
    });
    return (services.kekManager as unknown as { confirmPin: jest.Mock }).confirmPin;
  }

  it("blocks back while running, asks for the PIN, a wrong PIN keeps the screen, the right PIN leaves", async () => {
    const { services } = setup({ params: { mode: "send" }, history: { phase: "sending", role: "source" } });
    const confirm = withPin(services, "7391");
    const user = userEvent.setup();
    await renderWithServices(<HistoryTransferScreen />, services);
    expect(mockNav.prevented).toBe(true);
    await leave();
    expect(screen.getByTestId("history-leave-dialog")).toBeTruthy();
    expect(mockNav.dispatch).not.toHaveBeenCalled();

    await fireEvent.changeText(screen.getByTestId("history-leave-pin"), "0000");
    await user.press(screen.getByTestId("history-leave-confirm"));
    await waitFor(() => expect(screen.getByTestId("history-leave-error")).toBeTruthy());
    expect(mockNav.dispatch).not.toHaveBeenCalled();
    expect(screen.getByTestId("history-leave-pin").props.value).toBe("");

    await fireEvent.changeText(screen.getByTestId("history-leave-pin"), "7391");
    await user.press(screen.getByTestId("history-leave-confirm"));
    await waitFor(() => expect(mockNav.dispatch).toHaveBeenCalledWith({ type: "GO_BACK" }));
    expect(confirm).toHaveBeenLastCalledWith("7391");
    expect(mockNav.prevented).toBe(false);
    // Leaving does not stop the transfer.
    expect(services.historyTransfer.cancel).not.toHaveBeenCalled();
  });

  it("'Stay' closes the prompt and stays; paused or finished transfers leave without a PIN", async () => {
    const a = setup({ params: { mode: "receive" }, history: { phase: "receiving", role: "target" } });
    const user = userEvent.setup();
    const v = await renderWithServices(<HistoryTransferScreen />, a.services);
    await leave();
    await user.press(screen.getByTestId("history-leave-stay"));
    expect(screen.queryByTestId("history-leave-dialog")).toBeNull();
    expect(mockNav.dispatch).not.toHaveBeenCalled();
    await v.unmount();
    for (const phase of ["paused", "done", "failed", "cancelled"] as const) {
      const b = setup({ params: { mode: "receive" }, history: { phase, role: "target" } });
      const w = await renderWithServices(<HistoryTransferScreen />, b.services);
      expect(mockNav.prevented).toBe(false);
      await w.unmount();
    }
  });

  it("the app lock is never held up: while the app is locking the screen is left without asking", async () => {
    const { services } = setup({ params: { mode: "send" }, history: { phase: "sending", role: "source" } });
    await renderWithServices(<HistoryTransferScreen />, services);
    mockLock.unlocked = false;
    await leave();
    expect(mockNav.dispatch).toHaveBeenCalledWith({ type: "GO_BACK" });
    expect(screen.queryByTestId("history-leave-dialog")).toBeNull();
  });
});
