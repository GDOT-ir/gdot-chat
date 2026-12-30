/**
 * UI tests (Phase 1 step 3): recovery-code show/confirm and enter/restore, with fresh random
 * codes per test. Covers the components and the routes (restore, and step 10 recover mode).
 */
import React from "react";
import { render, screen, userEvent, waitFor } from "@testing-library/react-native";

import { RecoveryCodeEntry } from "@/components/identity/recovery-code-entry";
import { randomWordPositions, RecoveryCodeSetup } from "@/components/identity/recovery-code-setup";
import {
  entropyToWords,
  formatShare,
  generateRecoveryEntropy,
  splitRecoveryEntropy,
  wordsToEntropy,
} from "@/lib/identity/recovery-code";
import { wordlist } from "@scure/bip39/wordlists/english";

const mockCapture = jest.fn();
jest.mock("@/lib/identity/app-hardware-keys", () => ({
  setScreenCaptureBlocked: (b: boolean) => mockCapture(b),
}));

const expoRouter = jest.requireMock("expo-router") as {
  useRouter: () => { replace: jest.Mock; push: jest.Mock; back: jest.Mock };
  useLocalSearchParams: jest.Mock;
};

function freshCode() {
  const entropy = generateRecoveryEntropy();
  return { entropy, words: entropyToWords(entropy) };
}

describe("RecoveryCodeSetup (show + confirm 3 words)", () => {
  it("shows 24 numbered words, blocks capture while mounted, and confirms with the right words", async () => {
    const { words } = freshCode();
    const positions = randomWordPositions(24);
    const onConfirmed = jest.fn();
    const blocker = jest.fn();
    const user = userEvent.setup();
    const view = await render(
      <RecoveryCodeSetup words={words} onConfirmed={onConfirmed} setScreenCaptureBlocked={blocker} pickPositions={() => positions} />,
    );
    expect(blocker).toHaveBeenLastCalledWith(true);
    for (let i = 0; i < 24; i++) expect(screen.getByTestId(`recovery-word-${i + 1}`)).toHaveTextContent(`${i + 1}. ${words[i]}`);

    await user.press(screen.getByText("I wrote it down"));
    for (const p of positions) {
      // Prefixes and capitals are accepted (BIP39 words are unique by 4 letters).
      await user.type(screen.getByPlaceholderText(`Word #${p + 1}`), ` ${words[p]!.slice(0, 4).toUpperCase()}`);
    }
    await user.press(screen.getByText("Confirm"));
    expect(onConfirmed).toHaveBeenCalledTimes(1);

    await view.unmount();
    expect(blocker).toHaveBeenLastCalledWith(false);
  });

  it("rejects a wrong word, names its position, and can go back to the words", async () => {
    const { words } = freshCode();
    const positions = [2, 11, 23];
    const onConfirmed = jest.fn();
    const user = userEvent.setup();
    await render(<RecoveryCodeSetup words={words} onConfirmed={onConfirmed} pickPositions={() => positions} />);

    await user.press(screen.getByText("I wrote it down"));
    await user.type(screen.getByPlaceholderText("Word #3"), words[2]!);
    await user.type(screen.getByPlaceholderText("Word #12"), words[11] === "zoo" ? "abandon" : "zoo");
    await user.type(screen.getByPlaceholderText("Word #24"), words[23]!);
    await user.press(screen.getByText("Confirm"));
    expect(onConfirmed).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(/Word #12 does not match/);

    await user.press(screen.getByText("Show the words again"));
    expect(screen.getByTestId("recovery-word-12")).toHaveTextContent(`12. ${words[11]}`);
  });

  it("lists backup shares when given", async () => {
    const { words } = freshCode();
    const shares = [`gdot-s1-2-7-abcdef01 ${words.join(" ")}`, `gdot-s1-2-9-abcdef01 ${words.join(" ")}`];
    await render(<RecoveryCodeSetup words={words} shareTexts={shares} onConfirmed={jest.fn()} />);
    expect(screen.getByTestId("recovery-share-1")).toHaveTextContent(shares[0]!);
    expect(screen.getByTestId("recovery-share-2")).toHaveTextContent(shares[1]!);
  });

  it("random positions are distinct, sorted and in range", () => {
    for (let i = 0; i < 100; i++) {
      const p = randomWordPositions(24);
      expect(p).toHaveLength(3);
      expect(new Set(p).size).toBe(3);
      expect([...p].sort((a, b) => a - b)).toEqual(p);
      expect(p.every((x) => x >= 0 && x < 24)).toBe(true);
    }
  });
});

describe("RecoveryCodeEntry (enter / restore)", () => {
  it("restores from typed words (numbered, prefixes) with the passphrase", async () => {
    const { entropy, words } = freshCode();
    const passphrase = `pw ${Math.random()}`;
    const onRestore = jest.fn();
    const user = userEvent.setup();
    await render(<RecoveryCodeEntry onRestore={onRestore} />);

    const typed = words.map((w, i) => `${i + 1}. ${i % 2 ? w : w.slice(0, 4)}`).join(" ");
    await user.type(screen.getByPlaceholderText("Recovery code (24 words)"), typed);
    expect(screen.getByText("24 / 24 words")).toBeTruthy(); // numbering is not counted
    await user.type(screen.getByPlaceholderText("Extra recovery password (only if you set one)"), passphrase);
    await user.press(screen.getByText("Restore"));
    await waitFor(() => expect(onRestore).toHaveBeenCalledTimes(1));
    expect(onRestore.mock.calls[0][0].entropy).toEqual(entropy);
    expect(onRestore.mock.calls[0][0].passphrase).toBe(passphrase);
  });

  it("autocompletes the word being typed", async () => {
    const user = userEvent.setup();
    await render(<RecoveryCodeEntry onRestore={jest.fn()} />);
    const input = screen.getByPlaceholderText("Recovery code (24 words)");
    await user.type(input, "abando");
    await user.press(screen.getByText("abandon"));
    expect(input.props.value).toBe("abandon ");
  });

  it("explains a checksum error and a wrong word count without calling onRestore", async () => {
    const { words } = freshCode();
    const onRestore = jest.fn();
    const user = userEvent.setup();
    await render(<RecoveryCodeEntry onRestore={onRestore} />);
    const input = screen.getByPlaceholderText("Recovery code (24 words)");

    await user.type(input, words.slice(0, 23).join(" "));
    await user.press(screen.getByText("Restore"));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/has 24 words/));

    // Swap two words, then (rarely needed) bump the last word until the checksum is wrong.
    const bad = [...words];
    [bad[0], bad[1]] = [bad[1]!, bad[0]!];
    const valid = () => {
      try {
        wordsToEntropy(bad);
        return true;
      } catch {
        return false;
      }
    };
    while (valid()) bad[23] = wordlist[(wordlist.indexOf(bad[23]!) + 1) % 2048]!;
    await user.clear(input);
    await user.type(input, bad.join(" "));
    await user.press(screen.getByText("Restore"));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/not a valid recovery code/));
    expect(onRestore).not.toHaveBeenCalled();
  });

  it("restores from 2 of 3 backup shares and rejects a single share", async () => {
    const entropy = generateRecoveryEntropy();
    const shares = (await splitRecoveryEntropy(entropy)).map(formatShare);
    const onRestore = jest.fn();
    const user = userEvent.setup();
    await render(<RecoveryCodeEntry onRestore={onRestore} />);
    await user.press(screen.getByText("Backup pieces"));

    await user.type(screen.getByPlaceholderText("Backup piece 1"), shares[2]!);
    await user.press(screen.getByText("Restore"));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/Enter at least 2 backup pieces \(you entered 1\)\./i));
    expect(onRestore).not.toHaveBeenCalled();

    await user.type(screen.getByPlaceholderText("Backup piece 2"), shares[0]!);
    await user.press(screen.getByText("Restore"));
    await waitFor(() => expect(onRestore).toHaveBeenCalledTimes(1));
    expect(onRestore.mock.calls[0][0].entropy).toEqual(entropy);
  });
});

describe("recovery-code routes", () => {
  beforeEach(() => {
    mockCapture.mockReset();
    const { clearPendingRecoverySetup, takeRestoredRecoveryCode } = require("@/lib/identity/pending-recovery-code");
    clearPendingRecoverySetup();
    takeRestoredRecoveryCode();
  });

  it("recover mode (step 10) hands the code and passphrase to the app-PIN step as a recovery", async () => {
    const pinMod = require("@/lib/auth/pending-app-pin-auth");
    pinMod.clearPendingAppPinAuth();
    const EnterRecoveryCodeScreen = require("@/app/(auth)/enter-recovery-code").default;
    const { entropy, words } = freshCode();
    const passphrase = `pp-${Math.random().toString(36).slice(2)}`;
    expoRouter.useLocalSearchParams.mockReturnValue({ mode: "recover" });
    const user = userEvent.setup();
    await render(<EnterRecoveryCodeScreen />);
    expect(mockCapture).toHaveBeenLastCalledWith(true);
    await user.type(screen.getByPlaceholderText("Recovery code (24 words)"), words.join(" "));
    const pp = screen.queryByPlaceholderText(/passphrase/i);
    if (pp) await user.type(pp, passphrase);
    await user.press(screen.getByText("Restore"));
    await waitFor(() => expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(auth)/set-app-pin"));
    const pending = pinMod.takePendingAppPinAuth();
    expect(pending.kind).toBe("recover");
    expect(pending.recoveryEntropy).toEqual(entropy);
    expect(pending.passphrase).toBe(pp ? passphrase : "");
    expect(typeof pending.deviceName).toBe("string");
    expect(require("@/lib/identity/pending-recovery-code").takeRestoredRecoveryCode()).toBeNull();
    expoRouter.useLocalSearchParams.mockReturnValue({});
  });

  it("the setup screen without a pending code goes back to login", async () => {
    const RecoveryCodeScreen = require("@/app/(auth)/recovery-code").default;
    await render(<RecoveryCodeScreen />);
    expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(auth)/login");
    expect(screen.queryByTestId("recovery-word-1")).toBeNull();
  });

  it("setup shows the pending code, confirms and wipes it; entry hands the restored code back", async () => {
    const pendingMod = require("@/lib/identity/pending-recovery-code");
    const RecoveryCodeScreen = require("@/app/(auth)/recovery-code").default;
    const EnterRecoveryCodeScreen = require("@/app/(auth)/enter-recovery-code").default;
    const { entropy, words } = freshCode();
    const held = entropy.slice();
    pendingMod.setPendingRecoverySetup({ entropy: held, next: `/next-${Math.random().toString(36).slice(2)}` });
    const next = pendingMod.peekPendingRecoverySetup().next;
    const user = userEvent.setup();

    const setup = await render(<RecoveryCodeScreen />);
    expect(mockCapture).toHaveBeenLastCalledWith(true);
    expect(screen.getByTestId("recovery-word-1")).toHaveTextContent(`1. ${words[0]}`);
    await user.press(screen.getByText("I wrote it down"));
    for (let i = 1; i <= 24; i++) {
      const field = screen.queryByPlaceholderText(`Word #${i}`);
      if (field) await user.type(field, words[i - 1]!);
    }
    await user.press(screen.getByText("Confirm"));
    expect(expoRouter.useRouter().replace).toHaveBeenCalledWith(next);
    expect(pendingMod.peekPendingRecoverySetup()).toBeNull();
    expect(held.every((b: number) => b === 0)).toBe(true); // entropy zeroised after confirm
    await setup.unmount();
    expect(mockCapture).toHaveBeenLastCalledWith(false);

    expoRouter.useLocalSearchParams.mockReturnValueOnce({ next: "/after-restore" }).mockReturnValue({ next: "/after-restore" });
    await render(<EnterRecoveryCodeScreen />);
    await user.type(screen.getByPlaceholderText("Recovery code (24 words)"), words.join(" "));
    await user.press(screen.getByText("Restore"));
    await waitFor(() => expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/after-restore"));
    const restored = pendingMod.takeRestoredRecoveryCode();
    expect(restored.entropy).toEqual(entropy);
    expect(restored.passphrase).toBe("");
    expect(pendingMod.takeRestoredRecoveryCode()).toBeNull();
    expoRouter.useLocalSearchParams.mockReturnValue({});
  });
});
