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
    /// <summary>N4-09 Option 3: issue a fresh narrow-scope (notify-only) token for an active device.</summary>
    Task<NotifyTokenDto> IssueNotifyTokenAsync(Guid userId, Guid deviceId, CancellationToken ct = default);
}

public interface IUserService
{
    Task<User?> FindByUsernameAsync(string username, CancellationToken ct = default);
    Task<User> GetByIdAsync(Guid userId, CancellationToken ct = default);
    Task<IReadOnlyList<UserSummaryDto>> SearchByUsernameAsync(string query, int limit, CancellationToken ct = default);
}

public interface IAccountLifecycleService
{
    /// <summary>
    /// PERF-19 / SEC-22: streams all server-side metadata stored for the authenticated user
    /// as UTF-8 JSON (no secrets/hashes) from a single read-only REPEATABLE READ snapshot.
    /// Validates the user exists and is not deleted before calling <paramref name="onBeforeWrite"/>
    /// or writing any byte to <paramref name="output"/>.
    /// </summary>
    Task StreamMyDataExportAsync(
        Guid userId,
        Stream output,
        Action? onBeforeWrite = null,
        CancellationToken ct = default);

    /// <summary>
    /// SEC-22: permanently delete the authenticated user's account after confirming their username.
    /// Scrubs PII, deletes all devices/prekeys/tokens/challenges/link sessions/envelopes/memberships/
    /// history blobs/owned attachments, leaves append-only KT/device-list records intact, and disconnects SignalR.
    /// </summary>
    Task<DeleteAccountResponse> DeleteMyAccountAsync(
        Guid userId,
        Guid deviceId,
        DeleteAccountRequest? request,
        CancellationToken ct = default);
}

public interface IDeviceService
{
    Task UploadPreKeysAsync(Guid callerDeviceId, Guid deviceId, UploadPreKeysRequest request, CancellationToken ct = default);
    Task<bool> IsDeliverableDeviceAsync(Guid userId, Guid deviceId, CancellationToken ct = default);
    Task<PreKeyBundleDto> GetPreKeyBundleAsync(Guid userId, Guid deviceId, CancellationToken ct = default);
    Task<IReadOnlyList<OwnDeviceSummaryDto>> ListDevicesForUserAsync(Guid userId, CancellationToken ct = default);
    Task<int> CountAvailableOneTimePreKeysAsync(Guid deviceId, CancellationToken ct = default);
}

public sealed record AuthStatePurgeResult(int RefreshTokensDeleted, int LinkSessionsDeleted, int AuthChallengesDeleted = 0);

public interface IAuthStatePurgeService
{
    Task<AuthStatePurgeResult> PurgeExpiredAsync(CancellationToken ct = default);
}

public interface IMessageRelayService
{
    Task<Guid> EnqueueAsync(Guid senderDeviceId, SendMessageRequest request, CancellationToken ct = default);
    Task<IReadOnlyList<MessageEnvelopeDto>> GetPendingForDeviceAsync(Guid deviceId, int limit, CancellationToken ct = default);
    Task AckAsync(Guid deviceId, Guid envelopeId, CancellationToken ct = default);
    Task<int> PurgeExpiredAsync(CancellationToken ct = default);
}

public interface ISealedSenderService
{
    Task<SenderCertificateDto> IssueCertificateAsync(Guid callerUserId, Guid callerDeviceId, CancellationToken ct = default);
    Task UpdateDeviceDeliveryAccessAsync(Guid callerDeviceId, UpdateDeliveryAccessRequest request, CancellationToken ct = default);
    Task<DeliveryAccessStatusDto> GetDeviceDeliveryAccessAsync(Guid callerDeviceId, CancellationToken ct = default);
    Task<IReadOnlyList<DeviceSealedCapabilityDto>> GetUserSealedCapabilitiesAsync(Guid targetUserId, CancellationToken ct = default);
    Task UpdateGroupDeliveryAccessAsync(Guid callerUserId, Guid groupId, UpdateGroupDeliveryAccessRequest request, CancellationToken ct = default);
    Task<Guid> SendSealedMessageAsync(SendSealedMessageRequest request, CancellationToken ct = default);
    Task<SendSealedGroupMessageResponse> SendSealedGroupMessageAsync(Guid groupId, SendSealedGroupMessageRequest request, CancellationToken ct = default);
}

public interface IJwtTokenService
{
    string CreateAccessToken(User user, Device device, IReadOnlyCollection<string>? scopes = null);
    string CreateRefreshTokenPlaintext();
    string HashRefreshToken(string plaintext);
    ClaimsPrincipal ValidateAccessToken(string token);
    DateTimeOffset GetAccessTokenExpiry();
    string CreateNotifyToken(User user, Device device);
    DateTimeOffset GetNotifyTokenExpiry();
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

    /// <summary>Round 6: issue a one-time upload token without recording the caller on the token row.</summary>
    Task<IssueUploadTokenResponse> IssueAnonymousUploadTokenAsync(
        Guid callerUserId,
        Guid callerDeviceId,
        IssueUploadTokenRequest request,
        CancellationToken ct = default);

    /// <summary>Round 6: anonymous attachment creation using a one-time upload token (SenderDeviceId = null).</summary>
    Task<CreateAttachmentResponse> CreateAnonymousAsync(
        string uploadTokenBase64,
        CreateAttachmentRequest request,
        CancellationToken ct = default);

    Task<AttachmentStatusDto> GetAnonymousStatusAsync(
        string uploadTokenBase64,
        Guid attachmentId,
        CancellationToken ct = default);

    Task PutAnonymousChunkAsync(
        string uploadTokenBase64,
        Guid attachmentId,
        int chunkIndex,
        Stream body,
        long? contentLength,
        CancellationToken ct = default);

    Task CompleteAnonymousAsync(
        string uploadTokenBase64,
        Guid attachmentId,
        CancellationToken ct = default);

    Task DeleteAnonymousAsync(
        string uploadTokenBase64,
        Guid attachmentId,
        CancellationToken ct = default);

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
    Task<GroupMembershipOpsPageDto> ListOpsPageAsync(Guid callerUserId, Guid groupId, int afterEpoch, int? limit = null, CancellationToken ct = default);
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

    Task NotifyEnvelopeAvailableManyAsync(
        IReadOnlyList<Guid> recipientDeviceIds,
        Guid envelopeIdForPayload,
        CancellationToken ct = default);

    Task NotifyGroupMembershipChangedManyAsync(
        IReadOnlyList<Guid> recipientDeviceIds,
        GroupMembershipChangedPayload payload,
        CancellationToken ct = default);

    Task NotifyDeviceListChangedManyAsync(
        IReadOnlyList<Guid> recipientDeviceIds,
        DeviceListChangedPayload payload,
        CancellationToken ct = default) => Task.CompletedTask;

    Task NotifyPendingDeviceAddedManyAsync(
        IReadOnlyList<Guid> recipientDeviceIds,
        PendingDeviceAddedPayload payload,
        CancellationToken ct = default) => Task.CompletedTask;

    Task NotifyCosignRequestedManyAsync(
        IReadOnlyList<Guid> recipientDeviceIds,
        CosignRequestedPayload payload,
        CancellationToken ct = default) => Task.CompletedTask;
}
