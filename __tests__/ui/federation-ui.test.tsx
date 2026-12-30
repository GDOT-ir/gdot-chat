import React from "react";
import { render, fireEvent, waitFor } from "@testing-library/react-native";

import { FederatedDomainBadge } from "@/components/federation/federated-domain-badge";
import { FederationStatusCard } from "@/components/federation/federation-status-card";
import { AppServicesProvider } from "@/lib/services/app-services-context";
import AddContactScreen from "@/app/add-contact";

jest.mock("expo-router", () => ({
  Stack: { Screen: () => null },
  useRouter: () => ({ replace: jest.fn(), push: jest.fn(), back: jest.fn() }),
}));

describe("Round 9 Federation UI (1:1 & Group Parity + Settings + @domain Lookup)", () => {
  it("renders null for local chats and renders @domain + M=0 warning for remote chats", async () => {
    const local = await render(<FederatedDomainBadge serverDomain={null} />);
    expect(local.queryByTestId("federated-domain-badge")).toBeNull();

    const remoteVerified = await render(
      <FederatedDomainBadge
        serverDomain="Server-B.Example"
        unwitnessedWarning={false}
        testID="chat-federated-badge"
      />,
    );
    expect(remoteVerified.getByText("@server-b.example")).toBeTruthy();
    expect(remoteVerified.queryByTestId("federated-unwitnessed-warning")).toBeNull();

    const remoteGroupUnwitnessed = await render(
      <FederatedDomainBadge
        serverDomain="group-home.lan"
        unwitnessedWarning
        labelPrefix="Home server"
        testID="group-federated-badge"
      />,
    );
    expect(remoteGroupUnwitnessed.getByText("Home server: @group-home.lan")).toBeTruthy();
    expect(remoteGroupUnwitnessed.getByTestId("federated-unwitnessed-warning")).toBeTruthy();
    expect(remoteGroupUnwitnessed.getByText("No KT witnesses (M=0)")).toBeTruthy();
  });

  it("renders FederationStatusCard in disabled and enabled states with allow-listed peers and pinned keys", async () => {
    const disabledView = await render(
      <FederationStatusCard
        statusOverride={{ enabled: false, serverDomain: "", peers: [] }}
        pinnedOverride={[]}
      />,
    );
    expect(disabledView.getByText("Chatting with people on other servers")).toBeTruthy();
    expect(disabledView.getByText("Disabled")).toBeTruthy();

    const enabledView = await render(
      <FederationStatusCard
        statusOverride={{
          enabled: true,
          serverDomain: "server-a.example",
          peers: ["server-b.example", "chat.lan"],
        }}
        pinnedOverride={[
          {
            serverDomain: "server-b.example",
            serverId: "srv-b",
            federationPublicKey: "pub-b",
            ktPublicKey: "kt-b",
            senderCertPublicKey: null,
            libSignalTrustRootPublicKey: null,
            ktWitnessQuorum: 0,
            pinnedAt: 1000,
            lastVerifiedAt: 2000,
          },
        ]}
      />,
    );
    expect(enabledView.getByText("Enabled")).toBeTruthy();
    expect(enabledView.getByText("Approved other servers (2)")).toBeTruthy();
    expect(enabledView.getByText("• @server-b.example")).toBeTruthy();
    expect(enabledView.getByText("Trusted other servers (1)")).toBeTruthy();
    expect(enabledView.getByText("• @server-b.example (0 independent checkers needed)")).toBeTruthy();
  });

  it("looks up username@server-domain in AddContactScreen and displays remote badge + M=0 warning", async () => {
    const lookupFederatedUser = jest.fn(async () => ({
      userId: "33333333-3333-4333-8333-333333333333",
      username: "bob",
      serverDomain: "server-b.example",
      canonicalHandle: "bob@server-b.example",
      serverId: "srv-b",
      newlyPinned: true,
      trustRecord: {
        serverDomain: "server-b.example",
        serverId: "srv-b",
        federationPublicKey: "fed-b",
        ktPublicKey: "kt-b",
        senderCertPublicKey: null,
        libSignalTrustRootPublicKey: null,
        ktWitnessQuorum: 0,
        pinnedAt: 1,
        lastVerifiedAt: 1,
      },
      ktPolicy: {
        allowed: true,
        unwitnessedWarning: true,
        state: "no_witnesses" as const,
        validCount: 0,
        freshCount: 0,
        quorum: 0,
      },
      raw: {} as never,
    }));

    const mockServices = {
      identityStore: { getLocalIdentity: jest.fn(async () => ({ userId: "11111111-1111-4111-8111-111111111111" })) },
      usersApi: { search: jest.fn(async () => []) },
      federationClient: {
        lookupFederatedUser,
        fetchFederatedPreKeys: jest.fn(async () => ({ userId: "33333333-3333-4333-8333-333333333333", serverDomain: "server-b.example", bundles: [] })),
      },
      conversationStore: {
        getByPeer: jest.fn(async () => null),
        upsert: jest.fn(async () => undefined),
      },
    } as never;

    const screen = await render(
      <AppServicesProvider value={mockServices}>
        <AddContactScreen />
      </AppServicesProvider>,
    );

    const input = screen.getByPlaceholderText("Username, or username@server for other servers");
    await fireEvent.changeText(input, "bob@server-b.example");

    await waitFor(
      () => {
        expect(lookupFederatedUser).toHaveBeenCalledWith("bob@server-b.example");
        expect(screen.getByTestId("federated-contact-result")).toBeTruthy();
        expect(screen.getByText("bob@server-b.example")).toBeTruthy();
        expect(screen.getByText("No KT witnesses (M=0)")).toBeTruthy();
      },
      { timeout: 2500 },
    );
  });
});
