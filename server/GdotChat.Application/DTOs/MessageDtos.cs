namespace GdotChat.Application.DTOs;

public record SendMessageRequest(
    Guid RecipientUserId,
    Guid RecipientDeviceId,
    int MessageType,
    string CiphertextBase64);

public record MessageEnvelopeDto(
    Guid Id,
    Guid? SenderDeviceId,
    Guid? SenderUserId,
    int MessageType,
    string CiphertextBase64,
    DateTimeOffset CreatedAt,
    Guid? GroupId = null,
    bool Sealed = false,
    string? OriginServerDomain = null);

public record SessionResetRequest(Guid TargetDeviceId);

public record SessionResetRequestedPayload(Guid FromDeviceId, Guid FromUserId);

public record SendMessageResponse(Guid EnvelopeId);

public record EnvelopeAvailablePayload(Guid EnvelopeId);

/// <summary>
/// Content-free wake payload sent over /hubs/notify (scope: notify).
/// Intentionally carries no envelope id, sender, group, or message metadata.
/// </summary>
public record NotifyWakePayload(bool Wake = true);

public record PreKeysLowPayload(int RemainingCount);
