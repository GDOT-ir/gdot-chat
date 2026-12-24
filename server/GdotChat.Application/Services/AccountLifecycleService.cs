using GdotChat.Application.DTOs;
using GdotChat.Application.Interfaces;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Exceptions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;

namespace GdotChat.Application.Services;

/// <summary>
/// SEC-22: server-side GDPR data export and permanent account deletion.
///
/// Deletion tombstones the <see cref="User"/> row (scrubbing all identity keys while keeping
/// <see cref="User.Id"/> and <see cref="User.Username"/>) because:
///  1. PostgreSQL enforces append-only triggers on <c>device_lists</c> and all Key Transparency
///     Merkle-tree tables (<c>kt_leaves</c>, <c>kt_tree_nodes</c>, <c>kt_tree_heads</c>,
///     <c>kt_witness_cosignatures</c>), which must never be mutated or deleted.
///  2. Existing <c>chat_groups.CreatedByUserId</c> and incoming <c>attachments.RecipientUserId</c>
///     foreign keys remain valid for other users.
///  3. Reserving the username prevents immediate re-registration/impersonation.
/// All devices, prekeys, refresh tokens, auth challenges, link sessions, pending envelopes
/// addressed to the user, group memberships, history blobs (DB + object storage), and owned
/// attachments (DB + object storage) are permanently deleted, outgoing undelivered envelopes
/// have <c>SenderDeviceId</c> nulled to preserve recipient delivery while breaking the FK, and
/// every live SignalR connection for the user's devices is disconnected.
/// </summary>
public class AccountLifecycleService : IAccountLifecycleService
{
    public const int ExportSchemaVersion = 1;

    public const string ExportE2eeNotice =
        "GDOT Chat uses end-to-end encryption. Message contents, contact lists, and chat histories "
        + "are encrypted on your devices and are not stored in plaintext on this server, so this "
        + "export contains only server-side account metadata. Append-only signed device list history "
        + "and Key Transparency Merkle-tree log records are retained to preserve cryptographic "
        + "integrity for all users.";

    private readonly DbContext _db;
    private readonly IAttachmentStorage _storage;
    private readonly IDeviceConnectionTerminator _connections;
    private readonly ILogger<AccountLifecycleService> _logger;

    public AccountLifecycleService(
        DbContext db,
        IAttachmentStorage storage,
        IDeviceConnectionTerminator connections,
        ILogger<AccountLifecycleService> logger)
    {
        _db = db;
        _storage = storage;
        _connections = connections;
        _logger = logger;
    }

    public async Task<AccountExportDto> ExportMyDataAsync(Guid userId, CancellationToken ct = default)
    {
        var user = await _db.Set<User>()
            .AsNoTracking()
            .FirstOrDefaultAsync(u => u.Id == userId && !u.IsDeleted, ct)
            ?? throw new UserNotFoundException();

        var devices = await _db.Set<Device>()
            .AsNoTracking()
            .Where(d => d.UserId == userId)
            .OrderBy(d => d.CreatedAt)
            .ToListAsync(ct);

        var deviceIds = devices.Select(d => d.Id).ToArray();

        var deviceLists = await _db.Set<StoredDeviceList>()
            .AsNoTracking()
            .Where(l => l.UserId == userId)
            .OrderBy(l => l.Version)
            .Select(l => new AccountExportDeviceListDto(
                l.Version,
                l.SignerKind,
                l.IssuedAtMs,
                l.CreatedAt,
                Convert.ToBase64String(l.ListHash)))
            .ToListAsync(ct);

        var groups = await _db.Set<GroupMember>()
            .AsNoTracking()
            .Where(m => m.UserId == userId)
            .OrderBy(m => m.JoinedAt)
            .Select(m => new AccountExportGroupDto(
                m.GroupId,
                m.Role.ToString().ToLowerInvariant(),
                m.JoinedAt,
                m.LeftAt))
            .ToListAsync(ct);

        var pendingCount = deviceIds.Length == 0
            ? 0
            : await _db.Set<MessageEnvelope>()
                .AsNoTracking()
                .CountAsync(e => deviceIds.Contains(e.RecipientDeviceId), ct);

        var historyBlobs = await _db.Set<HistoryBlob>()
            .AsNoTracking()
            .Where(b =>
                b.UserId == userId
                || deviceIds.Contains(b.SenderDeviceId)
                || deviceIds.Contains(b.RecipientDeviceId))
            .OrderBy(b => b.CreatedAt)
            .Select(b => new AccountExportHistoryBlobDto(
                b.Id,
                b.SenderDeviceId,
                b.RecipientDeviceId,
                b.SizeBytes,
                b.ChunkCount,
                b.Status.ToString().ToLowerInvariant(),
                b.CreatedAt,
                b.ExpiresAt,
                b.CompletedAt))
            .ToListAsync(ct);

        var attachments = deviceIds.Length == 0
            ? new List<AccountExportAttachmentDto>()
            : await _db.Set<Attachment>()
                .AsNoTracking()
                .Where(a => a.SenderDeviceId != null && deviceIds.Contains(a.SenderDeviceId.Value))
                .OrderBy(a => a.CreatedAt)
                .Select(a => new AccountExportAttachmentDto(
                    a.Id,
                    a.SenderDeviceId,
                    a.RecipientUserId,
                    a.GroupId,
                    a.PlainSizeBytes,
                    a.ChunkCount,
                    a.Status.ToString().ToLowerInvariant(),
                    a.CreatedAt,
                    a.ExpiresAt,
                    a.CompletedAt,
                    a.DownloadedAt))
                .ToListAsync(ct);

        return new AccountExportDto(
            SchemaVersion: ExportSchemaVersion,
            ExportedAtUtc: DateTimeOffset.UtcNow,
            E2eeNotice: ExportE2eeNotice,
            Account: new AccountExportAccountDto(
                user.Id,
                user.Username,
                user.CreatedAt,
                user.CurrentDeviceListVersion,
                user.MasterIdentityKey is { Length: > 0 },
                user.UserSigningKey is { Length: > 0 }),
            Devices: devices.Select(d => new AccountExportDeviceDto(
                d.Id,
                d.Name,
                d.RegistrationId,
                Convert.ToBase64String(d.IdentityKeyPublic),
                d.DskPublic is null ? null : Convert.ToBase64String(d.DskPublic),
                d.HardwareLevel?.ToString(),
                d.State.ToString(),
                d.ActivatesAt,
                d.AddedInVersion,
                d.CreatedAt,
                d.LastSeenAt,
                d.SealedSenderSupported,
                d.AllowUnidentifiedFromAnyone,
                d.DeliveryAccessKeyHash is { Length: > 0 },
                !string.IsNullOrEmpty(d.PushToken),
                d.PushPlatform,
                d.PushTokenUpdatedAt,
                d.AppVersion)).ToList(),
            DeviceLists: deviceLists,
            Groups: groups,
            PendingEnvelopesCount: pendingCount,
            HistoryBlobs: historyBlobs,
            Attachments: attachments);
    }

    public async Task<DeleteAccountResponse> DeleteMyAccountAsync(
        Guid userId,
        string? confirmUsername,
        CancellationToken ct = default)
    {
        var normalizedConfirm = (confirmUsername ?? string.Empty).Trim().TrimStart('@');
        if (string.IsNullOrEmpty(normalizedConfirm))
            throw new InvalidMessageRequestException("CONFIRM_USERNAME_REQUIRED: confirmUsername is required to delete your account");

        var now = DateTimeOffset.UtcNow;
        Guid[] deviceIds;
        List<(Guid Id, int ChunkCount)> historyBlobsToDelete;
        List<(Guid Id, int ChunkCount)> attachmentsToDelete;

        await using (var tx = await _db.Database.BeginTransactionAsync(ct))
        {
            var user = await _db.Set<User>()
                .FromSql($"""SELECT * FROM users WHERE "Id" = {userId} FOR UPDATE""")
                .AsTracking()
                .FirstOrDefaultAsync(ct)
                ?? throw new UserNotFoundException();

            if (user.IsDeleted)
                throw new UserNotFoundException();

            if (!string.Equals(normalizedConfirm, user.Username, StringComparison.OrdinalIgnoreCase))
            {
                await tx.RollbackAsync(ct);
                throw new InvalidMessageRequestException(
                    "CONFIRM_USERNAME_MISMATCH: confirmation username does not match your account");
            }

            deviceIds = await _db.Set<Device>()
                .AsNoTracking()
                .Where(d => d.UserId == userId)
                .Select(d => d.Id)
                .ToArrayAsync(ct);

            historyBlobsToDelete = (await _db.Set<HistoryBlob>()
                .AsNoTracking()
                .Where(b =>
                    b.UserId == userId
                    || (deviceIds.Length > 0 && (deviceIds.Contains(b.SenderDeviceId) || deviceIds.Contains(b.RecipientDeviceId))))
                .Select(b => new { b.Id, b.ChunkCount })
                .ToListAsync(ct))
                .Select(b => (b.Id, b.ChunkCount))
                .ToList();

            attachmentsToDelete = deviceIds.Length == 0
                ? []
                : (await _db.Set<Attachment>()
                    .AsNoTracking()
                    .Where(a => a.SenderDeviceId != null && deviceIds.Contains(a.SenderDeviceId.Value))
                    .Select(a => new { a.Id, a.ChunkCount })
                    .ToListAsync(ct))
                    .Select(a => (a.Id, a.ChunkCount))
                    .ToList();

            if (deviceIds.Length > 0)
            {
                // 1. Delete pending incoming envelopes addressed to this user's devices.
                await _db.Set<MessageEnvelope>()
                    .Where(e => deviceIds.Contains(e.RecipientDeviceId))
                    .ExecuteDeleteAsync(ct);

                // 2. Null out SenderDeviceId on undelivered outgoing envelopes so recipient delivery
                //    is preserved while breaking the RESTRICT FK to the deleted device.
                await _db.Set<MessageEnvelope>()
                    .Where(e => e.SenderDeviceId != null && deviceIds.Contains(e.SenderDeviceId.Value))
                    .ExecuteUpdateAsync(s => s.SetProperty(e => e.SenderDeviceId, (Guid?)null), ct);

                // 3. Delete refresh tokens, prekeys, and auth challenges for all user devices.
                await _db.Set<RefreshToken>()
                    .Where(t => deviceIds.Contains(t.DeviceId))
                    .ExecuteDeleteAsync(ct);
                await _db.Set<SignedPreKey>()
                    .Where(k => deviceIds.Contains(k.DeviceId))
                    .ExecuteDeleteAsync(ct);
                await _db.Set<OneTimePreKey>()
                    .Where(k => deviceIds.Contains(k.DeviceId))
                    .ExecuteDeleteAsync(ct);
                await _db.Set<KyberPreKey>()
                    .Where(k => deviceIds.Contains(k.DeviceId))
                    .ExecuteDeleteAsync(ct);
                await _db.Set<AuthChallenge>()
                    .Where(c => deviceIds.Contains(c.DeviceId))
                    .ExecuteDeleteAsync(ct);
            }

            // 4. Delete link sessions owned or co-signed/approved by this user or any of their devices.
            await _db.Set<LinkSession>()
                .Where(s =>
                    s.CosignUserId == userId
                    || s.ApprovedUserId == userId
                    || (deviceIds.Length > 0 && deviceIds.Contains(s.NewDeviceId))
                    || (deviceIds.Length > 0 && s.CosignFirstDeviceId != null && deviceIds.Contains(s.CosignFirstDeviceId.Value)))
                .ExecuteDeleteAsync(ct);

            // 5. Remove group memberships (ChatGroup and membership op chain stay intact for other members).
            await _db.Set<GroupMember>()
                .Where(m => m.UserId == userId)
                .ExecuteDeleteAsync(ct);

            // 6. Delete history blob rows (including any referencing user's devices).
            if (historyBlobsToDelete.Count > 0)
            {
                var blobIds = historyBlobsToDelete.Select(b => b.Id).ToArray();
                await _db.Set<HistoryBlob>()
                    .Where(b => blobIds.Contains(b.Id))
                    .ExecuteDeleteAsync(ct);
            }

            // 7. Delete owned attachment rows (AttachmentDownloads cascade).
            if (attachmentsToDelete.Count > 0)
            {
                var attachmentIds = attachmentsToDelete.Select(a => a.Id).ToArray();
                await _db.Set<Attachment>()
                    .Where(a => attachmentIds.Contains(a.Id))
                    .ExecuteDeleteAsync(ct);
            }

            // 8. Delete devices (wipes push tokens, identity keys, DSKs, delivery access key hashes).
            if (deviceIds.Length > 0)
            {
                await _db.Set<Device>()
                    .Where(d => d.UserId == userId)
                    .ExecuteDeleteAsync(ct);
            }

            // 9. Scrub identity keys and tombstone user row (reserves Username, preserves append-only
            //    device_lists / KT Merkle tree and chat_groups.CreatedByUserId FK integrity).
            user.IsDeleted = true;
            user.DeletedAt = now;
            user.MasterIdentityKey = null;
            user.UserSigningKey = null;
            user.CurrentDeviceListVersion = 0;

            await _db.SaveChangesAsync(ct);
            await tx.CommitAsync(ct);
        }

        // Best-effort object storage cleanup after DB commit so a rolled-back transaction never destroys live media.
        foreach (var (id, chunkCount) in historyBlobsToDelete)
        {
            try
            {
                await _storage.DeleteAttachmentAsync(id, chunkCount, ct);
            }
            catch (Exception ex) when (!ct.IsCancellationRequested)
            {
                _logger.LogWarning(ex, "SEC-22: failed to delete history blob object {BlobId} from storage", id);
            }
        }

        foreach (var (id, chunkCount) in attachmentsToDelete)
        {
            try
            {
                await _storage.DeleteAttachmentAsync(id, chunkCount, ct);
            }
            catch (Exception ex) when (!ct.IsCancellationRequested)
            {
                _logger.LogWarning(ex, "SEC-22: failed to delete attachment object {AttachmentId} from storage", id);
            }
        }

        // Disconnect all live SignalR connections belonging to the deleted user's devices.
        foreach (var deviceId in deviceIds)
        {
            try
            {
                _connections.DisconnectDevice(deviceId);
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "SEC-22: failed to disconnect device {DeviceId} after account deletion", deviceId);
            }
        }

        return new DeleteAccountResponse(true, now);
    }
}
