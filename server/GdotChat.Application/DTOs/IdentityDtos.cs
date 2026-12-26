using GdotChat.Application.Validation;
namespace GdotChat.Application.DTOs;

/// <summary>Signal bundle for a device the submitted list adds. Keys come from the list itself.</summary>
public record DeviceBundleDto(
    Guid DeviceId,
    int RegistrationId,
    SignedPreKeyDto SignedPreKey,
    [MaxInboundCount(200)] IReadOnlyList<OneTimePreKeyDto> OneTimePreKeys,
    [MaxInboundCount(200)] IReadOnlyList<KyberPreKeyDto>? KyberPreKeys = null);

/// <summary>POST v1/accounts: username + MIK-signed device list v1 + the first device's bundle.</summary>
public record CreateAccountRequest(string Username, string SignedDeviceListBase64, DeviceBundleDto Device);

public record CreateAccountResult(Guid UserId, Guid DeviceId, long DeviceListVersion, string ListHashBase64);

/// <summary>POST v1/accounts/{userId}/device-lists: the next signed version + bundles of devices it adds.</summary>
public record SubmitDeviceListRequest(string SignedDeviceListBase64, [MaxInboundCount(64)] IReadOnlyList<DeviceBundleDto>? AddedDevices);

public record SubmitDeviceListResult(Guid UserId, long Version, string ListHashBase64);

/// <summary>GET v1/accounts/recovery?mik= — what a new phone needs to build the recovery list.</summary>
public record RecoveryLookupDto(Guid UserId, string Username, long Version, string SignedDeviceListBase64);

public record StoredDeviceListDto(long Version, string ListHashBase64, string SignedDeviceListBase64, long IssuedAt);

/// <summary>Signed tree head (RFC 9162 style). Root and signature are base64.</summary>
public record KtTreeHeadDto(long TreeSize, string RootHashBase64, long IssuedAt, string SignatureBase64);

public record KtWitnessCosignatureDto(string WitnessId, long CosignedAt, string SignatureBase64);

public record KtCheckpointDto(KtTreeHeadDto Head, IReadOnlyList<KtWitnessCosignatureDto> Cosignatures);

public record SubmitKtCosignatureRequest(
    string WitnessId,
    long TreeSize,
    string RootHashBase64,
    long SthIssuedAt,
    long CosignedAt,
    string SignatureBase64);

public record KtInclusionDto(
    long LeafIndex,
    long TreeSize,
    long IssuedAt,
    string ListHashBase64,
    IReadOnlyList<string> AuditPathBase64,
    KtTreeHeadDto Head,
    IReadOnlyList<KtWitnessCosignatureDto>? Cosignatures = null);

public record KtConsistencyDto(long From, long To, IReadOnlyList<string> ProofBase64);

public record KtPublicKeyDto(string PublicKeyBase64);

public record KtForkRequest([MaxInboundCount(64)] IReadOnlyList<Guid> ViewerUserIds);

// ---------- QR device linking (Phase 1 step 8) ----------

/// <summary>POST v1/link-sessions (new device, anonymous): its public keys + bundle; the QR secret only as a hash.</summary>
public record CreateLinkSessionRequest(
    string SecretHashBase64,
    string EphemeralPublicBase64,
    string IdentityKeyBase64,
    string DskPublicBase64,
    byte HwLevel,
    DeviceBundleDto Device);

public record CreateLinkSessionResult(Guid LinkId, DateTimeOffset ExpiresAt);

/// <summary>What the approving device sees after scanning (it checks the QR fingerprint against these keys).</summary>
public record LinkSessionDto(
    Guid LinkId,
    Guid DeviceId,
    int RegistrationId,
    string IdentityKeyBase64,
    string DskPublicBase64,
    byte HwLevel,
    string EphemeralPublicBase64,
    DateTimeOffset ExpiresAt,
    string Status);

/// <summary>POST v1/link-sessions/{id}/approve: the next signed list (adds exactly the new device) + sealed approval.</summary>
public record ApproveLinkSessionRequest(string SecretBase64, string SignedDeviceListBase64, string ApprovalCiphertextBase64);

/// <summary>
/// POST v1/link-sessions/{id}/cosign-draft: the next list body (new device ACTIVE) signed by the
/// first device's DSK. The signature covers the body only, so the second device is named at co-sign.
/// </summary>
public record CosignDraftRequest(string SecretBase64, string DraftBodyBase64, string FirstSignatureBase64, string ApprovalCiphertextBase64);

public record CosignRequestDto(
    Guid LinkId,
    Guid FirstDeviceId,
    string DraftBodyBase64,
    string FirstSignatureBase64,
    LinkSessionDto NewDevice);

/// <summary>POST v1/link-sessions/{id}/cosign: the second device's DSK signature over the same body.</summary>
public record CosignRequest(string SignatureBase64);

/// <summary>GET v1/link-sessions/{id}/result (new device polls): waiting, or approved + sealed approval (read once).</summary>
public record LinkSessionResultDto(string Status, Guid? UserId, string? ApprovalCiphertextBase64);

/// <summary>SignalR DeviceListChanged: a user's signed device list has a new version.</summary>
public record DeviceListChangedPayload(Guid UserId, long Version);

/// <summary>SignalR PendingDeviceAdded (own devices only): a device was added PENDING until activatesAt.</summary>
public record PendingDeviceAddedPayload(Guid UserId, Guid DeviceId, long ActivatesAt, long Version);

/// <summary>SignalR CosignRequested (own devices only): another own device asks to co-approve a link.</summary>
public record CosignRequestedPayload(Guid LinkId, Guid FirstDeviceId);

/// <summary>Username pre-check. Reason: null (available), "taken" or "invalid". Not a reservation.</summary>
public record UsernameAvailabilityDto(string Username, bool Available, string? Reason);
