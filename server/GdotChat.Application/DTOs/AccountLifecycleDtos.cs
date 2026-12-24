namespace GdotChat.Application.DTOs;

/// <summary>
/// SEC-22 / SEC-24: explicit confirmation and fresh single-use device-key step-up proof
/// required to permanently delete the authenticated account.
/// Both signatures are over AccountDeleteChallengeMessage.Build(nonce, userId, deviceId, origin, issuedAtMs).
/// </summary>
public record DeleteAccountRequest(
    string ConfirmUsername,
    Guid ChallengeId,
    string NonceBase64,
    string IdentitySignatureBase64,
    string DskSignatureBase64);

/// <summary>SEC-22: returned once the server has permanently scrubbed/deleted the account.</summary>
public record DeleteAccountResponse(bool Deleted, DateTimeOffset DeletedAtUtc);

/// <summary>SEC-22: GDPR data-portability export bundle (server-side metadata only; never contains secrets or hashes).</summary>
public record AccountExportDto(
    int SchemaVersion,
    DateTimeOffset ExportedAtUtc,
    string E2eeNotice,
    AccountExportAccountDto Account,
    IReadOnlyList<AccountExportDeviceDto> Devices,
    IReadOnlyList<AccountExportDeviceListDto> DeviceLists,
    IReadOnlyList<AccountExportGroupDto> Groups,
    int PendingEnvelopesCount,
    IReadOnlyList<AccountExportHistoryBlobDto> HistoryBlobs,
    IReadOnlyList<AccountExportAttachmentDto> Attachments,
    bool Complete = true);

public record AccountExportAccountDto(
    Guid UserId,
    string Username,
    DateTimeOffset CreatedAtUtc,
    long CurrentDeviceListVersion,
    bool HasMasterIdentityKey,
    bool HasUserSigningKey);

public record AccountExportDeviceDto(
    Guid DeviceId,
    string Name,
    int RegistrationId,
    string IdentityKeyPublicBase64,
    string? DskPublicBase64,
    string? HardwareLevel,
    string State,
    DateTimeOffset? ActivatesAtUtc,
    long? AddedInVersion,
    DateTimeOffset CreatedAtUtc,
    DateTimeOffset LastSeenAtUtc,
    bool SealedSenderSupported,
    bool AllowUnidentifiedFromAnyone,
    bool HasDeliveryAccessKey,
    bool HasPushToken,
    string? PushPlatform,
    DateTimeOffset? PushTokenUpdatedAtUtc,
    string? AppVersion);

public record AccountExportDeviceListDto(
    long Version,
    short SignerKind,
    long IssuedAtMs,
    DateTimeOffset CreatedAtUtc,
    string ListHashBase64);

public record AccountExportGroupDto(
    Guid GroupId,
    string Role,
    DateTimeOffset JoinedAtUtc,
    DateTimeOffset? LeftAtUtc);

public record AccountExportHistoryBlobDto(
    Guid BlobId,
    Guid SenderDeviceId,
    Guid RecipientDeviceId,
    long SizeBytes,
    int ChunkCount,
    string Status,
    DateTimeOffset CreatedAtUtc,
    DateTimeOffset ExpiresAtUtc,
    DateTimeOffset? CompletedAtUtc);

public record AccountExportAttachmentDto(
    Guid AttachmentId,
    Guid? SenderDeviceId,
    Guid? RecipientUserId,
    Guid? GroupId,
    long PlainSizeBytes,
    int ChunkCount,
    string Status,
    DateTimeOffset CreatedAtUtc,
    DateTimeOffset ExpiresAtUtc,
    DateTimeOffset? CompletedAtUtc,
    DateTimeOffset? DownloadedAtUtc);
