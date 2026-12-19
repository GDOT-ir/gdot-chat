namespace GdotChat.Application.DTOs;

public sealed record FederationWitnessDto(string Id, string PublicKey);

public sealed record FederationServerInfoDto(
    int ProtocolVersion,
    bool Enabled,
    string ServerDomain,
    string ServerId,
    string FederationPublicKey,
    string KtPublicKey,
    string? SenderCertPublicKey,
    string? LibSignalTrustRootPublicKey,
    IReadOnlyList<FederationWitnessDto> KtWitnesses,
    int KtWitnessQuorum,
    IReadOnlyList<string> CaPins);

public sealed record FederationStatusDto(
    bool Enabled,
    string ServerDomain,
    IReadOnlyList<string> Peers);

public sealed record S2SUserLookupResponse(
    Guid UserId,
    string Username,
    string ServerDomain,
    string ServerId,
    StoredDeviceListDto? LatestDeviceList,
    KtInclusionDto? KtInclusion,
    KtCheckpointDto? KtCheckpoint,
    FederationServerInfoDto ServerInfo);

public sealed record S2SPreKeyBundlesResponse(
    Guid UserId,
    string ServerDomain,
    IReadOnlyList<PreKeyBundleDto> Bundles);

public sealed record S2SDeliverMessageRequest(
    string IdempotencyKey,
    string OriginServerDomain,
    Guid RecipientUserId,
    Guid RecipientDeviceId,
    int MessageType,
    string CiphertextBase64,
    bool Sealed = false,
    string? DeliveryAccessKeyBase64 = null,
    Guid? GroupId = null);

public sealed record S2SDeliverMessageResponse(
    Guid EnvelopeId,
    bool Deduplicated);

public sealed record FederatedSendMessageRequest(
    string RecipientServerDomain,
    Guid RecipientUserId,
    Guid RecipientDeviceId,
    int MessageType,
    string CiphertextBase64,
    bool Sealed = false,
    string? DeliveryAccessKeyBase64 = null,
    string? ClientMessageId = null,
    Guid? GroupId = null);

public sealed record FederatedSendMessageResponse(
    Guid OutboxId,
    string IdempotencyKey,
    string Status,
    Guid? RemoteEnvelopeId = null);

// --- Round 9 Phase 9b: Home-Server Anchored Federated Groups ---

public sealed record FederatedGroupMemberRouteDto(
    Guid UserId,
    string ServerDomain,
    string Role = "member",
    bool Active = true);

public sealed record FederatedGroupOpDto(
    int Epoch,
    string BodyBase64,
    string SignatureBase64,
    Guid SignerUserId,
    Guid SignerDeviceId,
    DateTimeOffset CreatedAt);

public sealed record S2SGroupSyncRequest(
    Guid GroupId,
    string HomeServerDomain,
    string? EncryptedMetadataBase64,
    IReadOnlyList<FederatedGroupMemberRouteDto> Members,
    IReadOnlyList<FederatedGroupOpDto> Ops);

public sealed record S2SGroupSyncResponse(
    Guid GroupId,
    int SyncedRoutes,
    int SyncedOps);

public sealed record S2SGroupOpsResponse(
    Guid GroupId,
    string HomeServerDomain,
    IReadOnlyList<FederatedGroupMemberRouteDto> Members,
    IReadOnlyList<FederatedGroupOpDto> Ops);

public sealed record S2SGroupMessageItemDto(
    string IdempotencyKey,
    Guid RecipientUserId,
    Guid RecipientDeviceId,
    int MessageType,
    string CiphertextBase64,
    bool Sealed = false,
    string? DeliveryAccessKeyBase64 = null);

public sealed record S2SGroupMessagesRequest(
    string OriginServerDomain,
    IReadOnlyList<S2SGroupMessageItemDto> Envelopes);

public sealed record S2SGroupMessageResultDto(
    string IdempotencyKey,
    Guid? EnvelopeId,
    bool Deduplicated,
    string? Error = null);

public sealed record S2SGroupMessagesResponse(
    Guid GroupId,
    IReadOnlyList<S2SGroupMessageResultDto> Results);

public sealed record FederatedGroupSyncRequest(
    Guid GroupId,
    string? EncryptedMetadataBase64,
    IReadOnlyList<FederatedGroupMemberRouteDto> Members,
    IReadOnlyList<FederatedGroupOpDto> Ops);

public sealed record FederatedGroupPeerSyncStatusDto(
    string ServerDomain,
    bool Synced,
    string? Error = null);

public sealed record FederatedGroupSyncResponse(
    Guid GroupId,
    string HomeServerDomain,
    IReadOnlyList<FederatedGroupPeerSyncStatusDto> PeerResults);

public sealed record FederatedGroupMessageEnvelopeDto(
    string RecipientServerDomain,
    Guid RecipientUserId,
    Guid RecipientDeviceId,
    int MessageType,
    string CiphertextBase64,
    bool Sealed = false,
    string? DeliveryAccessKeyBase64 = null,
    string? ClientMessageId = null);

public sealed record FederatedGroupSendRequest(
    IReadOnlyList<FederatedGroupMessageEnvelopeDto> Envelopes);

public sealed record FederatedGroupServerDeliveryResult(
    string TargetServerDomain,
    Guid OutboxId,
    string IdempotencyKey,
    string Status,
    int EnvelopeCount);

public sealed record FederatedGroupSendResponse(
    Guid GroupId,
    IReadOnlyList<FederatedGroupServerDeliveryResult> Deliveries);
