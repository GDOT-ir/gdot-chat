/**
 * Phase 3 round 3 screens — encrypted chat backups: the Settings card, the backup hub, creating a
 * backup (passphrase rules, generated passphrase, progress, cancel, destinations) and restoring one
 * (file choice, errors, retry wait, settings default, report, post-recovery skip). The backup
 * service is a stand-in with a real zustand UI store (its crypto, format and restore rules are
 * covered by the vitest + server E2E suites); routing, inputs, choices and hand-offs are real.
 * File access is mocked. Every test makes its own ids and files.
 */
import React from "react";
import { Alert } from "react-native";
import { act, fireEvent, screen, userEvent, waitFor } from "@testing-library/react-native";
import { createStore } from "zustand/vanilla";

import BackupScreen from "@/app/backup";
import BackupCreateScreen from "@/app/backup-create";
import BackupRestoreScreen from "@/app/backup-restore";
import { BackupCard } from "@/components/backup/backup-card";
import { identityBannerText } from "@/components/identity/identity-alert-banner";
import { makeDestinationPolicy } from "@/lib/backup/backup-destinations";
import { generateBackupPassphrase } from "@/lib/backup/backup-passphrase";
import type { BackupUiState } from "@/lib/backup/backup-service";
import type { IdentityAlert } from "@/lib/identity/identity-alerts";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

const mockNav = { prevented: false, cb: null as null | (() => void) };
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
    useNavigation: () => ({ dispatch: jest.fn(), addListener: jest.fn(() => jest.fn()), isFocused: () => true }),
    useFocusEffect: (cb: () => void | (() => void)) => {
      const React = require("react");
      React.useEffect(() => {
        const cleanup = cb();
        return typeof cleanup === "function" ? cleanup : undefined;
      }, [cb]);
    },
    usePreventRemove: (prevent: boolean, cb: () => void) => {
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
type MockSaved = { uri: string; name: string; size: number };
const mockFiles = {
  saved: [] as MockSaved[],
  picked: null as MockSaved | null,
  deleted: [] as string[],
  shared: [] as string[],
  kept: [] as string[],
};
jest.mock("@/lib/backup/backup-file-io", () => ({
  listSavedBackups: jest.fn(async () => mockFiles.saved.slice()),
  deleteBackupFile: jest.fn(async (uri: string) => {
    mockFiles.deleted.push(uri);
    mockFiles.saved = mockFiles.saved.filter((s) => s.uri !== uri);
  }),
  pickBackupFile: jest.fn(async () => mockFiles.picked),
  backupDestinationIo: {
    share: jest.fn(async (uri: string) => void mockFiles.shared.push(uri)),
    saveLocal: jest.fn(async (uri: string) => {
      mockFiles.kept.push(uri);
      return "kept://" + uri;
    }),
    deleteFile: jest.fn(async () => undefined),
  },
}));

const expoRouter = jest.requireMock("expo-router") as {
  useRouter: () => { push: jest.Mock; back: jest.Mock; replace: jest.Mock };
  useLocalSearchParams: jest.Mock;
};
const router = expoRouter.useRouter();
let alertSpy: jest.SpyInstance;

const IDLE: BackupUiState = { phase: "idle", messages: 0, bytes: 0, estimateBytes: 0, error: null, errorCode: null, report: null };

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => ((resolve = a), (reject = b)));
  return { promise, resolve, reject };
}

function backupError(code: string) {
  return Object.assign(new Error(code), { code });
}

function report(over: Record<string, unknown> = {}) {
  return { meta: null, messages: 12, merged: 0, skipped: 0, media: 3, contactsRestored: 2, identityConflicts: [], verifiedKept: 0, verifyAgain: [], deviceLists: 0, memberships: 0, membershipsSkipped: [], alerts: 0, settings: null, chats: 4, ...over };
}

function mockBackupService(over: Partial<Record<string, jest.Mock>> = {}) {
  return {
    ui: createStore<BackupUiState>(() => ({ ...IDLE })),
    status: jest.fn(async () => ({ lastBackupAt: null as number | null, lastBackupBytes: null as number | null })),
    create: jest.fn(),
    restore: jest.fn(),
    peek: jest.fn(async () => ({ created: Date.UTC(2026, 11, 1, 9, 30), app: "gdot-chat" })),
    retryAt: jest.fn(async () => null as number | null),
    cancel: jest.fn(),
    resetUi: jest.fn(),
    estimate: jest.fn(async () => 0),
    ...over,
  };
}

function setup(opts: { svc?: ReturnType<typeof mockBackupService>; allowed?: ("share" | "local_save")[]; params?: Record<string, string> } = {}) {
  const backupService = opts.svc ?? mockBackupService();
  const backupDestinationPolicy = makeDestinationPolicy(opts.allowed ?? ["share", "local_save"], "Blocked by policy " + randomId("r"));
  const services = mockAppServices({ backupService, backupDestinationPolicy } as never);
  expoRouter.useLocalSearchParams.mockReturnValue(opts.params ?? {});
  return { services, backupService, backupDestinationPolicy };
}

async function pressAlertButton(text: string) {
  const buttons = alertSpy.mock.calls.at(-1)?.[2] as { text: string; onPress?: () => void }[] | undefined;
  const b = buttons?.find((x) => x.text === text);
  if (!b?.onPress) throw new Error("no alert button " + text);
  await act(() => b.onPress!());
}

async function fillCreateForm(user: ReturnType<typeof userEvent.setup>, pass: string, confirm = pass) {
  await fireEvent.changeText(screen.getByTestId("backup-pin"), "4826");
  await fireEvent.changeText(screen.getByTestId("backup-pass"), pass);
  await fireEvent.changeText(screen.getByTestId("backup-pass-confirm"), confirm);
  void user;
}

beforeEach(() => {
  alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
  mockKeepAwake.activateKeepAwakeAsync.mockClear();
  mockKeepAwake.deactivateKeepAwake.mockClear();
  mockNav.prevented = false;
  mockNav.cb = null;
  mockFiles.saved = [];
  mockFiles.picked = null;
  mockFiles.deleted = [];
  mockFiles.shared = [];
  mockFiles.kept = [];
  router.push.mockClear();
  router.back.mockClear();
  router.replace.mockClear();
});
afterEach(() => {
  alertSpy.mockRestore();
  expoRouter.useLocalSearchParams.mockReturnValue({});
});

describe("Settings card and backup hub", () => {
  it("the card shows 'no backup yet' or the last backup time and opens the hub", async () => {
    const a = setup();
    const user = userEvent.setup();
    const view = await renderWithServices(<BackupCard />, a.services);
    await waitFor(() => expect(screen.getByTestId("settings-backup-last")).toHaveTextContent(/No backup yet/));
    await user.press(screen.getByTestId("settings-backup-card"));
    expect(router.push).toHaveBeenLastCalledWith("/backup");
    await view.unmount();
    const b = setup();
    b.backupService.status.mockResolvedValue({ lastBackupAt: Date.UTC(2026, 10, 3), lastBackupBytes: 5 * 1024 * 1024 });
    await renderWithServices(<BackupCard />, b.services);
    await waitFor(() => expect(screen.getByTestId("settings-backup-last")).toHaveTextContent(/Last backup:/));
  });

  it("the hub links to create and restore and lists backups kept in the app with share and delete", async () => {
    const name = "gdot-backup-" + randomId("f") + ".gdotbk";
    mockFiles.saved = [{ uri: "file://saved/" + name, name, size: 3 * 1024 * 1024 }];
    const { services } = setup();
    const user = userEvent.setup();
    await renderWithServices(<BackupScreen />, services);
    await waitFor(() => expect(screen.getAllByTestId("backup-saved-row")).toHaveLength(1));
    expect(screen.getByText(name)).toBeTruthy();
    expect(screen.getByText("3.0 MB")).toBeTruthy();
    await user.press(screen.getByTestId("backup-create"));
    expect(router.push).toHaveBeenLastCalledWith("/backup-create");
    await user.press(screen.getByTestId("backup-restore"));
    expect(router.push).toHaveBeenLastCalledWith("/backup-restore");
    await user.press(screen.getByTestId("backup-saved-share"));
    await waitFor(() => expect(mockFiles.shared).toEqual(["file://saved/" + name]));
    await user.press(screen.getByTestId("backup-saved-delete"));
    await pressAlertButton("Delete");
    await waitFor(() => expect(screen.queryByTestId("backup-saved-row")).toBeNull());
    expect(mockFiles.deleted).toEqual(["file://saved/" + name]);
  });

  it("a destination policy without sharing hides the Share button", async () => {
    mockFiles.saved = [{ uri: "file://saved/" + randomId("x"), name: randomId("n") + ".gdotbk", size: 2048 }];
    const { services } = setup({ allowed: ["local_save"] });
    await renderWithServices(<BackupScreen />, services);
    await waitFor(() => expect(screen.getByTestId("backup-saved-row")).toBeTruthy());
    expect(screen.queryByTestId("backup-saved-share")).toBeNull();
  });
});

describe("Create a backup", () => {
  it("weak or mismatched passphrases keep the button disabled; the PIN is refused as a passphrase", async () => {
    const { services } = setup();
    const user = userEvent.setup();
    await renderWithServices(<BackupCreateScreen />, services);
    await fillCreateForm(user, "short");
    await fireEvent(screen.getByTestId("backup-understood"), "valueChange", true);
    expect(screen.getByTestId("backup-strength")).toHaveTextContent(/Weak/);
    expect(screen.getByTestId("backup-start")).toBeDisabled();
    await fireEvent.changeText(screen.getByTestId("backup-pin"), "482648264826");
    await fireEvent.changeText(screen.getByTestId("backup-pass"), "482648264826");
    await fireEvent.changeText(screen.getByTestId("backup-pass-confirm"), "482648264826");
    expect(screen.getByTestId("backup-strength")).toHaveTextContent(/Weak/);
    expect(screen.getByTestId("backup-start")).toBeDisabled();
    const good = generateBackupPassphrase();
    await fireEvent.changeText(screen.getByTestId("backup-pass"), good);
    await fireEvent.changeText(screen.getByTestId("backup-pass-confirm"), good + "x");
    expect(screen.getByTestId("backup-mismatch")).toBeTruthy();
  });

  it("needs the 'cannot be reset' check; a generated passphrase fills both fields and is shown to write down", async () => {
    const { services, backupService } = setup();
    const done = deferred<unknown>();
    backupService.create.mockReturnValue(done.promise);
    const user = userEvent.setup();
    await renderWithServices(<BackupCreateScreen />, services);
    await fireEvent.changeText(screen.getByTestId("backup-pin"), "1357");
    await user.press(screen.getByTestId("backup-generate"));
    const words = screen.getByTestId("backup-generated");
    expect(words).toBeTruthy();
    expect(screen.getByTestId("backup-strength")).toHaveTextContent(/Strong/);
    expect(screen.getByTestId("backup-start")).toBeDisabled();
    await fireEvent(screen.getByTestId("backup-understood"), "valueChange", true);
    await user.press(screen.getByTestId("backup-media-previews"));
    expect(screen.getByTestId("backup-start")).toBeEnabled();
    await user.press(screen.getByTestId("backup-start"));
    const input = backupService.create.mock.calls[0]![0];
    expect(input.pin).toBe("1357");
    expect(input.passphrase).toBe(input.confirm);
    expect(input.passphrase.split(" ")).toHaveLength(6);
    expect(input.mediaMode).toBe("previews");
    expect(screen.getByTestId("backup-create-progress")).toBeTruthy();
    await act(async () => done.resolve({ uri: "tmp://" + randomId("u"), name: "b.gdotbk", bytes: 1, counts: { messages: 0, media: 0, contacts: 0 } }));
  });

  it("a fair passphrase needs 'use anyway'", async () => {
    const { services } = setup();
    const user = userEvent.setup();
    await renderWithServices(<BackupCreateScreen />, services);
    // Three distinct dictionary words: about 50 bits → fair.
    const fair = "orbit pancake velvet";
    await fillCreateForm(user, fair);
    await fireEvent(screen.getByTestId("backup-understood"), "valueChange", true);
    expect(screen.getByTestId("backup-strength")).toHaveTextContent(/Fair/);
    expect(screen.getByTestId("backup-start")).toBeDisabled();
    await fireEvent(screen.getByTestId("backup-accept-fair"), "valueChange", true);
    expect(screen.getByTestId("backup-start")).toBeEnabled();
  });

  it("progress keeps the screen awake, blocks leaving and can be cancelled", async () => {
    const { services, backupService } = setup();
    const done = deferred<unknown>();
    backupService.create.mockImplementation(() => {
      backupService.ui.setState({ phase: "writing", messages: 42, bytes: 2 * 1024 * 1024 });
      return done.promise;
    });
    backupService.cancel.mockImplementation(() => {
      backupService.ui.setState({ ...IDLE, phase: "error", errorCode: "CANCELLED", error: "Cancelled" });
      done.reject(backupError("CANCELLED"));
    });
    const user = userEvent.setup();
    await renderWithServices(<BackupCreateScreen />, services);
    await fillCreateForm(user, generateBackupPassphrase());
    await fireEvent(screen.getByTestId("backup-understood"), "valueChange", true);
    await user.press(screen.getByTestId("backup-start"));
    await waitFor(() => expect(screen.getByText(/Writing backup… 42 messages · 2.0 MB/)).toBeTruthy());
    await waitFor(() => expect(mockKeepAwake.activateKeepAwakeAsync).toHaveBeenCalledWith("gdot-backup"));
    expect(mockNav.prevented).toBe(true);
    await act(() => mockNav.cb!());
    await pressAlertButton("Cancel backup");
    expect(backupService.cancel).toHaveBeenCalled();
    await waitFor(() => expect(screen.getByTestId("backup-create-form")).toBeTruthy());
    expect(mockNav.prevented).toBe(false);
    await waitFor(() => expect(mockKeepAwake.deactivateKeepAwake).toHaveBeenCalledWith("gdot-backup"));
    expect(alertSpy.mock.calls.filter((c) => c[0] === "Backup not made")).toHaveLength(0);
  });

  it("a wrong PIN is reported and the form stays", async () => {
    const { services, backupService } = setup();
    backupService.create.mockRejectedValue(new Error("AUTH_FAILED"));
    const user = userEvent.setup();
    await renderWithServices(<BackupCreateScreen />, services);
    await fillCreateForm(user, generateBackupPassphrase());
    await fireEvent(screen.getByTestId("backup-understood"), "valueChange", true);
    await user.press(screen.getByTestId("backup-start"));
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Backup not made", "Wrong PIN."));
    expect(screen.getByTestId("backup-create-form")).toBeTruthy();
  });

  it("when done the file can be shared or kept; the temporary copy is deleted on close unless kept", async () => {
    const uri = "tmp://" + randomId("u");
    const a = setup();
    a.backupService.create.mockResolvedValue({ uri, name: "x.gdotbk", bytes: 4096, counts: { messages: 9, media: 2, contacts: 3 } });
    const user = userEvent.setup();
    const view = await renderWithServices(<BackupCreateScreen />, a.services);
    await fillCreateForm(user, generateBackupPassphrase());
    await fireEvent(screen.getByTestId("backup-understood"), "valueChange", true);
    await user.press(screen.getByTestId("backup-start"));
    await waitFor(() => expect(screen.getByTestId("backup-create-summary")).toHaveTextContent("9 messages, 2 media files, 3 contacts · 4 KB"));
    await user.press(screen.getByTestId("backup-dest-share"));
    await waitFor(() => expect(mockFiles.shared).toEqual([uri]));
    await view.unmount();
    await waitFor(() => expect(mockFiles.deleted).toEqual([uri]));

    const uri2 = "tmp://" + randomId("u");
    const b = setup({ allowed: ["local_save"] });
    b.backupService.create.mockResolvedValue({ uri: uri2, name: "y.gdotbk", bytes: 10, counts: { messages: 1, media: 0, contacts: 0 } });
    const view2 = await renderWithServices(<BackupCreateScreen />, b.services);
    await fillCreateForm(user, generateBackupPassphrase());
    await fireEvent(screen.getByTestId("backup-understood"), "valueChange", true);
    await user.press(screen.getByTestId("backup-start"));
    await waitFor(() => expect(screen.getByTestId("backup-dest-local")).toBeTruthy());
    expect(screen.queryByTestId("backup-dest-share")).toBeNull();
    await user.press(screen.getByTestId("backup-dest-local"));
    await waitFor(() => expect(screen.getByTestId("backup-dest-done")).toHaveTextContent("Kept in this app."));
    expect(mockFiles.kept).toEqual([uri2]);
    await view2.unmount();
    await act(async () => undefined);
    expect(mockFiles.deleted).toEqual([uri]);
  });
});

describe("Restore from a backup", () => {
  it("after recovery (fresh) settings are on by default and Skip goes to the chats", async () => {
    const { services } = setup({ params: { fresh: "1" } });
    const user = userEvent.setup();
    await renderWithServices(<BackupRestoreScreen />, services);
    expect(screen.getByText("Restore your chats?")).toBeTruthy();
    expect(screen.getByTestId("backup-restore-settings").props.value).toBe(true);
    await user.press(screen.getByTestId("backup-restore-skip"));
    expect(router.replace).toHaveBeenLastCalledWith("/(tabs)/chats");
  });

  it("on an existing phone settings are off by default and there is no Skip", async () => {
    const { services } = setup();
    await renderWithServices(<BackupRestoreScreen />, services);
    expect(screen.getByTestId("backup-restore-settings").props.value).toBe(false);
    expect(screen.queryByTestId("backup-restore-skip")).toBeNull();
  });

  it("picking a file shows its date; restore passes the inputs and shows the report", async () => {
    const picked = { uri: "cache://" + randomId("p"), name: randomId("n") + ".gdotbk", size: 100 };
    mockFiles.picked = picked;
    const { services, backupService } = setup({ params: { fresh: "1" } });
    backupService.restore.mockImplementation(async () => {
      backupService.ui.setState({ phase: "done" });
      return report({ verifyAgain: ["u1", "u2"], identityConflicts: ["u3"], membershipsSkipped: ["g1"], merged: 2 });
    });
    const user = userEvent.setup();
    const view = await renderWithServices(<BackupRestoreScreen />, services);
    await user.press(screen.getByTestId("backup-restore-pick"));
    await waitFor(() => expect(screen.getByTestId("backup-restore-chosen")).toHaveTextContent(new RegExp(picked.name + " · made ")));
    expect(screen.getByTestId("backup-restore-start")).toBeDisabled();
    await fireEvent.changeText(screen.getByTestId("backup-restore-pin"), "2468");
    await fireEvent.changeText(screen.getByTestId("backup-restore-pass"), "some long passphrase");
    await user.press(screen.getByTestId("backup-restore-start"));
    expect(backupService.restore).toHaveBeenCalledWith({ pin: "2468", passphrase: "some long passphrase", uri: picked.uri, restoreSettings: true, freshInstall: true });
    await waitFor(() => expect(screen.getByTestId("backup-report-counts")).toHaveTextContent("12 messages in 4 chats · 3 media files · 2 contacts"));
    expect(screen.getByTestId("backup-report-verify-again")).toHaveTextContent(/2 contact\(s\) were verified before/);
    expect(screen.getByTestId("backup-report-conflicts")).toBeTruthy();
    expect(screen.getByTestId("backup-report-groups-skipped")).toBeTruthy();
    await user.press(screen.getByTestId("backup-restore-done"));
    expect(router.replace).toHaveBeenLastCalledWith("/(tabs)/chats");
    await view.unmount();
    await waitFor(() => expect(mockFiles.deleted).toEqual([picked.uri]));
  });

  it("a saved backup can be chosen and is not deleted afterwards; Done goes back on an existing phone", async () => {
    const s = { uri: "file://saved/" + randomId("s"), name: randomId("n") + ".gdotbk", size: 5000 };
    mockFiles.saved = [s];
    const { services, backupService } = setup();
    backupService.restore.mockResolvedValue(report());
    const user = userEvent.setup();
    const view = await renderWithServices(<BackupRestoreScreen />, services);
    await waitFor(() => expect(screen.getByTestId("backup-restore-saved")).toBeTruthy());
    await user.press(screen.getByTestId("backup-restore-saved"));
    await waitFor(() => expect(screen.getByTestId("backup-restore-chosen")).toBeTruthy());
    await fireEvent.changeText(screen.getByTestId("backup-restore-pin"), "1111");
    await fireEvent.changeText(screen.getByTestId("backup-restore-pass"), "pw " + randomId("p"));
    await user.press(screen.getByTestId("backup-restore-start"));
    expect(backupService.restore.mock.calls[0]![0]).toMatchObject({ uri: s.uri, restoreSettings: false, freshInstall: false });
    await user.press(await screen.findByTestId("backup-restore-done"));
    expect(router.back).toHaveBeenCalled();
    await view.unmount();
    await act(async () => undefined);
    expect(mockFiles.deleted).toEqual([]);
  });

  it("a file that is not a backup is refused when chosen", async () => {
    mockFiles.picked = { uri: "cache://" + randomId("bad"), name: "photo.jpg", size: 10 };
    const svc = mockBackupService({ peek: jest.fn(async () => Promise.reject(backupError("NOT_A_BACKUP"))) });
    const { services } = setup({ svc });
    const user = userEvent.setup();
    await renderWithServices(<BackupRestoreScreen />, services);
    await user.press(screen.getByTestId("backup-restore-pick"));
    await waitFor(() => expect(screen.getByTestId("backup-restore-error")).toHaveTextContent("This is not a gdot backup file."));
    expect(screen.queryByTestId("backup-restore-chosen")).toBeNull();
  });

  it.each([
    ["WRONG_ACCOUNT", "This backup belongs to a different account."],
    ["TRUNCATED", "The backup file is incomplete (cut off). Nothing was changed."],
    ["CORRUPT", "The backup file is damaged. Nothing was changed."],
    ["BUSY", "Another copy or backup is running. Try again when it is done."],
  ])("error %s is explained in plain words", async (code, text) => {
    mockFiles.saved = [{ uri: "file://saved/" + randomId("s"), name: randomId("n") + ".gdotbk", size: 1 }];
    const { services, backupService } = setup();
    backupService.restore.mockRejectedValue(backupError(code));
    const user = userEvent.setup();
    await renderWithServices(<BackupRestoreScreen />, services);
    await user.press(await screen.findByTestId("backup-restore-saved"));
    await waitFor(() => expect(screen.getByTestId("backup-restore-chosen")).toBeTruthy());
    await fireEvent.changeText(screen.getByTestId("backup-restore-pin"), "1111");
    await fireEvent.changeText(screen.getByTestId("backup-restore-pass"), "pw " + randomId("p"));
    await user.press(screen.getByTestId("backup-restore-start"));
    await waitFor(() => expect(screen.getByTestId("backup-restore-error")).toHaveTextContent(text));
  });

  it("after wrong passphrases a wait is shown and Restore is disabled until it ends", async () => {
    mockFiles.saved = [{ uri: "file://saved/" + randomId("s"), name: randomId("n") + ".gdotbk", size: 1 }];
    const { services, backupService } = setup();
    backupService.restore.mockRejectedValue(backupError("WRONG_PASSPHRASE"));
    backupService.retryAt.mockResolvedValueOnce(null).mockResolvedValue(Date.now() + 30_000);
    const user = userEvent.setup();
    await renderWithServices(<BackupRestoreScreen />, services);
    await user.press(await screen.findByTestId("backup-restore-saved"));
    await waitFor(() => expect(screen.getByTestId("backup-restore-chosen")).toBeTruthy());
    await fireEvent.changeText(screen.getByTestId("backup-restore-pin"), "1111");
    await fireEvent.changeText(screen.getByTestId("backup-restore-pass"), "wrong " + randomId("p"));
    await user.press(screen.getByTestId("backup-restore-start"));
    await waitFor(() => expect(screen.getByTestId("backup-restore-error")).toHaveTextContent("Wrong passphrase, or the file was changed."));
    expect(screen.getByTestId("backup-restore-wait")).toHaveTextContent(/Try again in (29|30) s/);
    expect(screen.getByTestId("backup-restore-start")).toBeDisabled();
  });

  it("a running restore keeps the screen awake, blocks leaving and can be cancelled", async () => {
    mockFiles.saved = [{ uri: "file://saved/" + randomId("s"), name: randomId("n") + ".gdotbk", size: 1 }];
    const { services, backupService } = setup();
    const done = deferred<unknown>();
    backupService.restore.mockImplementation(() => {
      backupService.ui.setState({ phase: "restoring", messages: 7 });
      return done.promise;
    });
    backupService.cancel.mockImplementation(() => {
      backupService.ui.setState({ ...IDLE, phase: "error", errorCode: "CANCELLED" });
      done.reject(backupError("CANCELLED"));
    });
    const user = userEvent.setup();
    await renderWithServices(<BackupRestoreScreen />, services);
    await user.press(await screen.findByTestId("backup-restore-saved"));
    await waitFor(() => expect(screen.getByTestId("backup-restore-chosen")).toBeTruthy());
    await fireEvent.changeText(screen.getByTestId("backup-restore-pin"), "1111");
    await fireEvent.changeText(screen.getByTestId("backup-restore-pass"), "pw " + randomId("p"));
    await user.press(screen.getByTestId("backup-restore-start"));
    await waitFor(() => expect(screen.getByText("Restoring… 7 messages")).toBeTruthy());
    await waitFor(() => expect(mockKeepAwake.activateKeepAwakeAsync).toHaveBeenCalledWith("gdot-restore"));
    expect(mockNav.prevented).toBe(true);
    await user.press(screen.getByTestId("backup-restore-cancel"));
    await waitFor(() => expect(screen.getByTestId("backup-restore-form")).toBeTruthy());
    expect(screen.queryByTestId("backup-restore-error")).toBeNull();
    expect(mockNav.prevented).toBe(false);
  });
});

describe("Backup alert banners (1:1 and group parity)", () => {
  const alert = (kind: string, severity: string) => ({ id: randomId("a"), kind, severity, contactUserId: randomId("u"), createdAt: Date.now() }) as unknown as IdentityAlert;
  it.each(["chat", "group"] as const)("verify-again and identity-conflict texts in a %s", (ctx) => {
    const name = "Contact " + randomId("c");
    const again = identityBannerText(name, [alert("backup_verify_again", "info")], false, ctx);
    expect(again).toMatchObject({ title: "Verify this contact again", blocking: false });
    expect(again!.body).toContain("You had verified " + name + " before");
    const conflict = identityBannerText(name, [alert("backup_identity_conflict", "critical")], false, ctx);
    expect(conflict).toMatchObject({ title: "Identity differs from your backup", blocking: false });
    expect(conflict!.body).toContain(name + "'s identity on this phone is different");
    const mixed = identityBannerText(name, [alert("backup_verify_again", "info"), alert("contact_device_added", "warning")], false, ctx);
    expect(mixed!.title).toBe("Contact's devices changed");
  });
});
