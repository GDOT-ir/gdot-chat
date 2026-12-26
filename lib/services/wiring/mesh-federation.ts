import type { ApiClient } from "@/lib/api/api-client";
import { API_BASE_URL } from "@/lib/config";
import { MessageChangeBus } from "@/lib/chat/message-change-bus";
// eslint-disable-next-line import/no-unresolved -- platform file (database.native.ts / database.web.ts), resolved by Metro
import { sqlCipherDatabase } from "@/lib/db/database";
import { MeshRelayStore } from "@/lib/db/mesh-relay-store";
import type { IMessageStore } from "@/lib/db/message-store";
import { createApiFederationTransport, FederationClient } from "@/lib/federation/federation-client";
import { FederatedServerTrustStore } from "@/lib/federation/federated-trust-store";
import type { IContactTrustStore } from "@/lib/identity/contact-trust-store";
import type { IDeviceListStore } from "@/lib/identity/device-list-store";
import type { HardwareKeys } from "@/lib/identity/hardware-keys";
import type { IOwnIdentityStore } from "@/lib/identity/own-identity-store";
import { syncMeshBeaconIdentity } from "@/lib/mesh/mesh-beacon-cert";
import { MeshRelayService } from "@/lib/mesh/mesh-relay-service";
import { getMeshTransport } from "@/lib/mesh/resolve-mesh-transport";
import { appLockStore } from "@/lib/session/app-lock-store";
import { authStore } from "@/lib/session/auth-store";
import type { DisappearingService } from "@/lib/session/disappearing/disappearing-service";
import { getGdotMeshNativeModule } from "../../../modules/gdot-mesh/src";

export function wireFederationAndMesh(deps: {
  apiClient: ApiClient;
  messageStore: IMessageStore;
  disappearing: DisappearingService;
  messageChangeBus: MessageChangeBus;
  ownIdentityStore: IOwnIdentityStore;
  contactTrustStore: IContactTrustStore;
  deviceListStore: IDeviceListStore;
  hardwareKeys: Pick<HardwareKeys, "sign">;
}) {
  const {
    apiClient,
    messageStore,
    disappearing,
    messageChangeBus,
    ownIdentityStore,
    contactTrustStore,
    deviceListStore,
    hardwareKeys,
  } = deps;

  const federatedTrustStore = new FederatedServerTrustStore(sqlCipherDatabase);
  const federationClient = new FederationClient(
    createApiFederationTransport({
      get: apiClient.get.bind(apiClient),
      post: apiClient.post.bind(apiClient),
      baseUrl: API_BASE_URL,
      getAccessToken: () => authStore.getAccessToken(),
    }),
    federatedTrustStore,
  );

  const meshRelayStore = new MeshRelayStore(sqlCipherDatabase);
  const meshRelayService = new MeshRelayService({
    transport: getMeshTransport(),
    store: meshRelayStore,
    messageStore,
    isTombstoned: (clientId) => disappearing.isGone({ clientId }),
    onIncomingMessage: (msg) => {
      messageChangeBus.emit(msg.conversationId);
    },
  });
  appLockStore.onUnlock(() => {
    void syncMeshBeaconIdentity({
      native: getGdotMeshNativeModule(),
      ownIdentityStore,
      contactTrustStore,
      deviceListStore,
      hardwareKeys,
    })
      .catch(() => undefined)
      .then(() => meshRelayService.initialize())
      .catch(() => undefined);
  });

  return {
    federatedTrustStore,
    federationClient,
    meshRelayStore,
    meshRelayService,
  };
}
