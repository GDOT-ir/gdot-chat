import React from "react";
import { Linking } from "react-native";
import { fireEvent, render, screen, waitFor } from "@testing-library/react-native";

import AboutScreen from "@/app/about";
import RegisterScreen from "@/app/(auth)/register";
import { AboutLegalCard } from "@/components/legal/about-legal-card";
import { ServerLegalLinks } from "@/components/servers/server-legal-links";
import { clearPendingRegistration } from "@/lib/auth/pending-registration";
import { clearPendingRecoverySetup } from "@/lib/identity/pending-recovery-code";
import { PRIVACY_POLICY, SUPPORT_CONTACT, TERMS_OF_USE } from "@/lib/legal";
import { useSettingsStore } from "@/stores/settings-store";
import { mockAppServices, renderWithServices } from "./helpers";

const mockPush = jest.fn();
jest.mock("expo-router", () => ({
  useRouter: () => ({ push: mockPush, replace: jest.fn(), back: jest.fn() }),
  useLocalSearchParams: () => ({}),
  Link: ({ children }: { children: React.ReactNode }) => children,
}));

describe("About & Legal UI (FEAT-25)", () => {
  beforeEach(() => {
    mockPush.mockClear();
    jest.restoreAllMocks();
    useSettingsStore.setState({ acceptedLegalVersions: null });
    clearPendingRegistration();
    clearPendingRecoverySetup();
  });

  it("AboutLegalCard navigates to /about", async () => {
    await render(<AboutLegalCard />);
    await fireEvent.press(screen.getByTestId("settings-about-legal-card"));
    expect(mockPush).toHaveBeenCalledWith("/about");
  });

  it("AboutScreen renders version, GitHub support link, legal modals, and licenses", async () => {
    const openSpy = jest.spyOn(Linking, "openURL").mockResolvedValue(undefined);
    await render(<AboutScreen />);

    expect(screen.getByTestId("about-version")).toBeTruthy();
    expect(screen.getByTestId("about-support-link")).toBeTruthy();
    await fireEvent.press(screen.getByTestId("about-support-link"));
    expect(openSpy).toHaveBeenCalledWith(SUPPORT_CONTACT.url);

    await fireEvent.press(screen.getByTestId("about-privacy-row"));
    expect(screen.getByTestId("legal-modal-title").props.children).toBe(PRIVACY_POLICY.title);
    expect(screen.getByTestId("legal-modal-draft-notice")).toBeTruthy();
    expect(screen.queryByTestId("legal-modal-open-web")).toBeNull();
    await fireEvent.press(screen.getByTestId("legal-modal-close"));

    await fireEvent.press(screen.getByTestId("about-terms-row"));
    expect(screen.getByTestId("legal-modal-title").props.children).toBe(TERMS_OF_USE.title);
    await fireEvent.press(screen.getByTestId("legal-modal-close"));

    await fireEvent.press(screen.getByTestId("about-licenses-row"));
    expect(screen.getByTestId("licenses-modal-title")).toBeTruthy();
    expect(screen.getByTestId("licenses-list")).toBeTruthy();
  });

  it("ServerLegalLinks hides when empty, renders valid HTTPS/contact links, and drops http://", async () => {
    const openSpy = jest.spyOn(Linking, "openURL").mockResolvedValue(undefined);
    const { rerender } = await render(
      <ServerLegalLinks privacyPolicyUrl={null} termsUrl={null} operatorContact={null} />,
    );
    expect(screen.queryByTestId("server-legal-card")).toBeNull();

    await rerender(
      <ServerLegalLinks
        privacyPolicyUrl="https://chat.test/privacy"
        termsUrl="http://chat.test/insecure-terms"
        operatorContact="ops@chat.test"
      />,
    );
    expect(screen.getByTestId("server-legal-privacy")).toBeTruthy();
    expect(screen.queryByTestId("server-legal-terms")).toBeNull();
    expect(screen.getByTestId("server-legal-contact")).toBeTruthy();
    await fireEvent.press(screen.getByTestId("server-legal-privacy"));
    expect(openSpy).toHaveBeenCalledWith("https://chat.test/privacy");
    await fireEvent.press(screen.getByTestId("server-legal-contact"));
    expect(openSpy).toHaveBeenCalledWith("mailto:ops@chat.test");
  });

  it("RegisterScreen opens legal readers and records accepted versions on continue", async () => {
    const services = mockAppServices({
      accountsApi: {
        usernameAvailable: jest.fn(async () => ({ available: true })),
      } as never,
    });
    await renderWithServices(<RegisterScreen />, services);

    expect(screen.getByTestId("register-legal-consent")).toBeTruthy();
    await fireEvent.changeText(screen.getByTestId("register-username-input"), "alice_test");

    await fireEvent.press(screen.getByTestId("register-terms-link"));
    expect(screen.getByTestId("legal-modal-title").props.children).toBe(TERMS_OF_USE.title);
    await fireEvent.press(screen.getByTestId("legal-modal-close"));

    await fireEvent.press(screen.getByTestId("register-privacy-link"));
    expect(screen.getByTestId("legal-modal-title").props.children).toBe(PRIVACY_POLICY.title);
    await fireEvent.press(screen.getByTestId("legal-modal-close"));

    expect(screen.getByTestId("register-username-input").props.value).toBe("alice_test");
    await fireEvent.press(screen.getByTestId("register-continue-button"));

    await waitFor(() => {
      expect(useSettingsStore.getState().acceptedLegalVersions).toMatchObject({
        privacyVersion: PRIVACY_POLICY.version,
        termsVersion: TERMS_OF_USE.version,
      });
    });
  });
});
