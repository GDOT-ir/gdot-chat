using GdotChat.Application.Validation;
namespace GdotChat.Application.DTOs;

public record SenderCertificateDto(
    string CertificateBase64,
    DateTimeOffset IssuedAt,
    DateTimeOffset ExpiresAt,
    string ServerId,
    string? LibSignalCertificateBase64 = null);

public record UpdateDeliveryAccessRequest(
    string? DeliveryAccessKeyHashBase64,
    bool AllowUnidentifiedFromAnyone,
    bool SealedSenderSupported);

public record DeliveryAccessStatusDto(
    bool SealedSenderSupported,
    bool AllowUnidentifiedFromAnyone,
    bool HasDeliveryAccessKey);

public record DeviceSealedCapabilityDto(
    Guid DeviceId,
    bool SealedSenderSupported,
    bool AllowUnidentifiedFromAnyone);

public record SendSealedMessageRequest(
    Guid RecipientUserId,
    Guid RecipientDeviceId,
    string SealedBase64,
    string? AccessKeyBase64 = null);

public record SealedGroupRecipientItem(
    Guid RecipientDeviceId,
    string SealedBase64,
    string? AccessKeyBase64 = null);

public record SendSealedGroupMessageRequest(
    [MaxInboundCount(1024)] IReadOnlyList<SealedGroupRecipientItem> Sealed,
    string? AccessKeyBase64 = null);

public record SendSealedGroupMessageResponse(int DeliveredCount);

public record UpdateGroupDeliveryAccessRequest(string? DeliveryAccessKeyHashBase64);

public record IssueUploadTokenRequest(
    Guid? RecipientUserId,
    Guid? GroupId,
    long SizeBytes);

public record IssueUploadTokenResponse(
    string UploadTokenBase64,
    DateTimeOffset ExpiresAt);
