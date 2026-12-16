using System.Security.Claims;
using GdotChat.Application.DTOs;
using GdotChat.Domain.Entities;

namespace GdotChat.Application.Interfaces;

public interface IAuthService
{
    Task<AuthResultDto> RefreshAsync(string refreshToken, CancellationToken ct = default);
    /// <summary>
    /// Destructive logout of one device (SEC-04): revokes its whole refresh-token family,
    /// deactivates the device (its keys are wiped on the phone, so it can never decrypt again),
    /// drops its undelivered envelopes and closes its realtime connections.
    /// </summary>
    Task LogoutDeviceAsync(Guid userId, Guid deviceId, CancellationToken ct = default);
    /// <summary>Phase 1 step 6: issue a single-use login challenge for a device (any deviceId; no existence leak).</summary>
    Task<LoginChallengeDto> CreateChallengeAsync(Guid deviceId, CancellationToken ct = default);
    /// <summary>Phase 1 step 6: tokens for an XEdDSA (identity key) + P-256 (DSK) signed challenge.</summary>
    Task<AuthResultDto> VerifyChallengeAsync(VerifyChallengeRequest request, CancellationToken ct = default);
}

public interface IUserService
{
    Task<User?> FindByUsernameAsync(string username, CancellationToken ct = default);
    Task<User> GetByIdAsync(Guid userId, CancellationToken ct = default);
    Task<IReadOnlyList<UserSummaryDto>> SearchByUsernameAsync(string query, int limit, CancellationToken ct = default);
}

public interface IDeviceService
{
    Task UploadPreKeysAsync(Guid callerDeviceId, Guid deviceId, UploadPreKeysRequest request, CancellationToken ct = default);
    Task<PreKeyBundleDto> GetPreKeyBundleAsync(Guid userId, Guid deviceId, CancellationToken ct = default);
    Task<IReadOnlyList<DeviceSummaryDto>> ListDevicesForUserAsync(Guid userId, CancellationToken ct = default);
    Task<int> CountAvailableOneTimePreKeysAsync(Guid deviceId, CancellationToken ct = default);
}

public interface IMessageRelayService
{
    Task<Guid> EnqueueAsync(Guid senderDeviceId, SendMessageRequest request, CancellationToken ct = default);
    Task<IReadOnlyList<MessageEnvelopeDto>> GetPendingForDeviceAsync(Guid deviceId, int limit, CancellationToken ct = default);
    Task AckAsync(Guid deviceId, Guid envelopeId, CancellationToken ct = default);
    Task<int> PurgeExpiredAsync(CancellationToken ct = default);
}

public interface IJwtTokenService
{
    string CreateAccessToken(User user, Device device, IReadOnlyCollection<string>? scopes = null);
    string CreateRefreshTokenPlaintext();
    string HashRefreshToken(string plaintext);
    ClaimsPrincipal ValidateAccessToken(string token);
    DateTimeOffset GetAccessTokenExpiry();
}

public interface IAttachmentService
{
    Task<CreateAttachmentResponse> CreateAsync(
        Guid senderDeviceId,
        CreateAttachmentRequest request,
        CancellationToken ct = default);

    Task PutChunkAsync(
        Guid senderDeviceId,
        Guid attachmentId,
        int chunkIndex,
        Stream body,
        long? contentLength,
        CancellationToken ct = default);

    Task<AttachmentStatusDto> GetStatusAsync(
        Guid callerDeviceId,
        Guid attachmentId,
        CancellationToken ct = default);

    Task CompleteAsync(Guid senderDeviceId, Guid attachmentId, CancellationToken ct = default);

    Task GetChunkAsync(
        Guid recipientDeviceId,
        Guid attachmentId,
        int chunkIndex,
        Stream destination,
        CancellationToken ct = default);

    Task DownloadCompleteAsync(
        Guid recipientDeviceId,
        Guid attachmentId,
        CancellationToken ct = default);

    Task DeleteAsync(Guid senderDeviceId, Guid attachmentId, CancellationToken ct = default);

    Task<int> PurgeExpiredAsync(CancellationToken ct = default);
}

public interface IGroupService
{
    Task<GroupSummaryDto> CreateAsync(Guid callerUserId, Guid callerDeviceId, CreateGroupRequest request, CancellationToken ct = default);
    Task<GroupListPageDto> ListMyGroupsAsync(
        Guid callerUserId,
        int? limit = null,
        string? afterCursor = null,
        CancellationToken ct = default);
    Task<IReadOnlyList<GroupMemberDto>> ListMembersAsync(Guid callerUserId, Guid groupId, CancellationToken ct = default);
    Task AddMembersAsync(Guid callerUserId, Guid callerDeviceId, Guid groupId, AddGroupMembersRequest request, CancellationToken ct = default);
    Task RemoveMemberAsync(Guid callerUserId, Guid callerDeviceId, Guid groupId, Guid subjectUserId, string? signedMembershipBase64, CancellationToken ct = default);
    Task LeaveAsync(Guid callerUserId, Guid callerDeviceId, Guid groupId, string? signedMembershipBase64, CancellationToken ct = default);
    Task<IReadOnlyList<GroupMembershipOpDto>> ListOpsAsync(Guid callerUserId, Guid groupId, int afterEpoch, CancellationToken ct = default);
    Task ConfirmLegacyAsync(Guid callerUserId, Guid callerDeviceId, Guid groupId, string signedMembershipBase64, CancellationToken ct = default);
    Task<SendGroupMessageResponse> SendAsync(Guid callerUserId, Guid callerDeviceId, Guid groupId, SendGroupMessageRequest request, CancellationToken ct = default);
}

public interface ISessionResetService
{
    Task RequestAsync(Guid callerDeviceId, Guid callerUserId, Guid targetDeviceId, CancellationToken ct = default);
}

public interface IMessageNotifier
{
    Task NotifyEnvelopeAvailableAsync(Guid recipientDeviceId, Guid envelopeId, CancellationToken ct = default);
    Task NotifyPreKeysLowAsync(Guid deviceId, int remainingCount, CancellationToken ct = default);
    Task NotifySessionResetRequestedAsync(
        Guid targetDeviceId,
        Guid fromDeviceId,
        Guid fromUserId,
        CancellationToken ct = default);

    Task NotifyGroupMembershipChangedAsync(
        Guid recipientDeviceId,
        GroupMembershipChangedPayload payload,
        CancellationToken ct = default);

    /// <summary>
    /// Wake many devices with one SignalR Groups call (same EnvelopeAvailable payload).
    /// Clients treat this as a poll trigger; the specific envelope id is not required.
    /// </summary>
    Task NotifyEnvelopeAvailableManyAsync(
        IReadOnlyList<Guid> recipientDeviceIds,
        Guid envelopeIdForPayload,
        CancellationToken ct = default);

    /// <summary>One Groups call for the same membership payload.</summary>
    Task NotifyGroupMembershipChangedManyAsync(
        IReadOnlyList<Guid> recipientDeviceIds,
        GroupMembershipChangedPayload payload,
        CancellationToken ct = default);

    /// <summary>Step 8: a signed device list changed (own devices + users sharing a group).</summary>
    Task NotifyDeviceListChangedManyAsync(
        IReadOnlyList<Guid> recipientDeviceIds,
        DeviceListChangedPayload payload,
        CancellationToken ct = default) => Task.CompletedTask;

    /// <summary>Step 8: a device was added PENDING (own devices only, so they can veto).</summary>
    Task NotifyPendingDeviceAddedManyAsync(
        IReadOnlyList<Guid> recipientDeviceIds,
        PendingDeviceAddedPayload payload,
        CancellationToken ct = default) => Task.CompletedTask;

    /// <summary>Step 8: another own device asks to co-approve an instant link (two devices).</summary>
    Task NotifyCosignRequestedManyAsync(
        IReadOnlyList<Guid> recipientDeviceIds,
        CosignRequestedPayload payload,
        CancellationToken ct = default) => Task.CompletedTask;
}
