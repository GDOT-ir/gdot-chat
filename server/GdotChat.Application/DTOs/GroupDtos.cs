using GdotChat.Application.Validation;
namespace GdotChat.Application.DTOs;

public record CreateGroupRequest(
    [MaxInboundCount(256)] IReadOnlyList<Guid> MemberUserIds,
    string? EncryptedMetadataBase64,
    string? SignedMembershipBase64 = null);

public record GroupSummaryDto(
    Guid Id,
    string? EncryptedMetadataBase64,
    Guid CreatedByUserId,
    DateTimeOffset CreatedAt,
    DateTimeOffset LastActivityAt,
    int MemberCount,
    string MyRole,
    string? HomeServerDomain = null);

public record GroupMemberDto(
    Guid UserId,
    string Username,
    string Role,
    DateTimeOffset JoinedAt,
    DateTimeOffset? LeftAt,
    string? ServerDomain = null);

public record AddGroupMembersRequest([MaxInboundCount(256)] IReadOnlyList<Guid> UserIds, [MaxInboundCount(256)] IReadOnlyList<string>? SignedMembershipBase64 = null);

public record RemoveGroupMemberRequest(Guid UserId, string? SignedMembershipBase64 = null);

public record LeaveGroupRequest(string? SignedMembershipBase64);

public record ConfirmGroupMembershipRequest(string SignedMembershipBase64);

public record GroupMembershipOpDto(int Epoch, string BodyBase64, string SignatureBase64, Guid SignerUserId, Guid SignerDeviceId);

public record GroupMembershipOpsPageDto(
    IReadOnlyList<GroupMembershipOpDto> Items,
    bool HasMore,
    int? NextAfterEpoch);

public record SendGroupMessageRequest(
    int MessageType,
    string CiphertextBase64);

public record SendGroupMessageResponse(
    Guid GroupId,
    int FanOutCount,
    IReadOnlyList<Guid> EnvelopeIds);

public record GroupMembershipChangedPayload(
    Guid GroupId,
    string Change,
    Guid ActorUserId,
    Guid? SubjectUserId,
    DateTimeOffset At);

public record GroupListPageDto(
    IReadOnlyList<GroupSummaryDto> Items,
    string? NextCursor);
