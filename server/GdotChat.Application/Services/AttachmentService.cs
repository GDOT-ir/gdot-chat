using GdotChat.Application.DTOs;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Domain.Exceptions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace GdotChat.Application.Services;

public class AttachmentService : IAttachmentService
{
    private readonly GdotChat.Application.Identity.IdentityClock _identityClock;
    private readonly DbContext _db;
    private readonly IAttachmentStorage _storage;
    private readonly AttachmentOptions _options;
    private readonly ILogger<AttachmentService> _logger;

    public AttachmentService(
        DbContext db,
        IAttachmentStorage storage,
        IOptions<AttachmentOptions> options,
        ILogger<AttachmentService> logger,
        GdotChat.Application.Identity.IdentityClock? identityClock = null)
    {
        _identityClock = identityClock ?? GdotChat.Application.Identity.IdentityClock.System;
        _db = db;
        _storage = storage;
        _options = options.Value;
        _logger = logger;
    }

    public async Task<CreateAttachmentResponse> CreateAsync(
        Guid senderDeviceId,
        CreateAttachmentRequest request,
        CancellationToken ct = default)
    {
        if (request.SizeBytes <= 0)
            throw new InvalidAttachmentRequestException("sizeBytes must be positive");
        if (request.SizeBytes > _options.MaxSizeBytes)
            throw new AttachmentTooLargeException();

        Guid? groupId = request.GroupId;
        Guid? recipientUserId = null;
        var senderUserId = await _db.Set<Device>()
            .Where(d => d.Id == senderDeviceId)
            .Select(d => d.UserId)
            .FirstAsync(ct);
        var deliverable = DeviceDelivery.Deliverable(_identityClock.UtcNow);
        List<(Guid DeviceId, Guid UserId)> recipients;

        if (groupId is Guid gid)
        {
            var member = await _db.Set<GroupMember>()
                .AnyAsync(m => m.GroupId == gid && m.UserId == senderUserId && m.LeftAt == null, ct);
            if (!member)
                throw new ForbiddenDeviceException();
            // BUG-03 option B: snapshot the same recipient set GroupService.SendAsync fans
            // out to (active devices of active members, minus the sending device).
            recipients = (await _db.Set<Device>()
                    .Where(deliverable)
                    .Where(d => d.Id != senderDeviceId
                                && _db.Set<GroupMember>().Any(m =>
                                    m.GroupId == gid && m.UserId == d.UserId && m.LeftAt == null))
                    .Select(d => new { d.Id, d.UserId })
                    .ToListAsync(ct))
                .Select(d => (d.Id, d.UserId))
                .ToList();
        }
        else
        {
            // BUG-04: 1:1 media may be fetched by every device of the contact AND the sender's
            // other devices (same fan-out as 1:1 messages), not by one recipient device.
            // Phase 3 round 1: our own other devices now show sent media (sync transcripts) and
            // always download it, so they are tracked too: the blob is kept until every
            // deliverable device of the contact AND every other deliverable device of the sender
            // has downloaded it (or the TTL ends). The sending device itself is never tracked.
            var peer = request.RecipientUserId ?? throw new InvalidAttachmentRequestException("recipientUserId is required");
            if (peer == senderUserId)
                throw new InvalidAttachmentRequestException("recipientUserId must be another user");
            recipients = (await _db.Set<Device>()
                    .Where(deliverable)
                    .Where(d => d.UserId == peer
                                || (d.UserId == senderUserId && d.Id != senderDeviceId))
                    .Select(d => new { d.Id, d.UserId })
                    .ToListAsync(ct))
                .Select(d => (d.Id, d.UserId))
                .ToList();
            if (!recipients.Any(r => r.UserId == peer))
                throw new DeviceNotFoundException();
            recipientUserId = peer;
        }

        var activeCount = await _db.Set<Attachment>().CountAsync(
            a => a.SenderDeviceId == senderDeviceId
                 && (a.Status == AttachmentStatus.Uploading || a.Status == AttachmentStatus.Ready)
                 && a.ExpiresAt > DateTimeOffset.UtcNow,
            ct);
        if (activeCount >= _options.MaxActivePerDevice)
            throw new AttachmentConflictException("Too many active attachments for this device");

        var now = DateTimeOffset.UtcNow;
        var chunkSize = _options.ChunkSizeBytes;
        var chunkCount = (int)((request.SizeBytes + chunkSize - 1) / chunkSize);
        var attachment = new Attachment
        {
            Id = Guid.NewGuid(),
            SenderDeviceId = senderDeviceId,
            RecipientUserId = recipientUserId,
            GroupId = groupId,
            PlainSizeBytes = request.SizeBytes,
            ChunkSizeBytes = chunkSize,
            ChunkCount = chunkCount,
            Status = AttachmentStatus.Uploading,
            CreatedAt = now,
            ExpiresAt = now.AddDays(_options.TtlDays),
        };
        _db.Set<Attachment>().Add(attachment);
        {
            foreach (var (deviceId, userId) in recipients)
            {
                _db.Set<AttachmentDownload>().Add(new AttachmentDownload
                {
                    AttachmentId = attachment.Id,
                    DeviceId = deviceId,
                    UserId = userId,
                    CreatedAt = now,
                });
            }
        }
        await _db.SaveChangesAsync(ct);

        return new CreateAttachmentResponse(
            attachment.Id,
            attachment.ChunkSizeBytes,
            attachment.ChunkCount,
            attachment.ExpiresAt);
    }

    public async Task PutChunkAsync(
        Guid senderDeviceId,
        Guid attachmentId,
        int chunkIndex,
        Stream body,
        long? contentLength,
        CancellationToken ct = default)
    {
        var attachment = await LoadFreshAsync(attachmentId, ct);
        AssertSender(attachment, senderDeviceId);
        if (attachment.Status != AttachmentStatus.Uploading)
            throw new AttachmentConflictException("Attachment is not accepting uploads");
        if (chunkIndex < 0 || chunkIndex >= attachment.ChunkCount)
            throw new InvalidAttachmentRequestException("chunk index out of range");

        var expected = ExpectedCiphertextLength(attachment, chunkIndex);
        if (contentLength is null)
            throw new InvalidAttachmentRequestException("Content-Length is required");
        if (contentLength.Value != expected)
            throw new InvalidAttachmentRequestException("chunk size is invalid");

        var existingSize = await _storage.GetChunkSizeAsync(attachmentId, chunkIndex, ct);
        if (existingSize == expected)
        {
            await DrainAsync(body, ct);
            return;
        }

        await _storage.PutChunkAsync(attachmentId, chunkIndex, body, expected, ct);
    }

    public async Task<AttachmentStatusDto> GetStatusAsync(
        Guid callerDeviceId,
        Guid attachmentId,
        CancellationToken ct = default)
    {
        var attachment = await LoadFreshAsync(attachmentId, ct);
        await AssertPartyAsync(attachment, callerDeviceId, ct);
        var chunks = await _storage.ListChunksAsync(attachmentId, attachment.ChunkCount, ct);
        return new AttachmentStatusDto(
            attachment.Id,
            attachment.PlainSizeBytes,
            attachment.ChunkSizeBytes,
            attachment.ChunkCount,
            chunks.Select(c => c.Index).OrderBy(i => i).ToList(),
            attachment.Status.ToString().ToLowerInvariant(),
            attachment.ExpiresAt);
    }

    public async Task CompleteAsync(Guid senderDeviceId, Guid attachmentId, CancellationToken ct = default)
    {
        var attachment = await LoadFreshAsync(attachmentId, ct);
        AssertSender(attachment, senderDeviceId);
        if (attachment.Status == AttachmentStatus.Ready)
            return;
        if (attachment.Status != AttachmentStatus.Uploading)
            throw new AttachmentConflictException("Attachment cannot be completed");

        var chunks = await _storage.ListChunksAsync(attachmentId, attachment.ChunkCount, ct);
        if (chunks.Count != attachment.ChunkCount)
            throw new AttachmentConflictException("Not all chunks have been uploaded");

        var byIndex = chunks.ToDictionary(c => c.Index, c => c.SizeBytes);
        for (var i = 0; i < attachment.ChunkCount; i++)
        {
            if (!byIndex.TryGetValue(i, out var size) || size != ExpectedCiphertextLength(attachment, i))
                throw new AttachmentConflictException("Not all chunks have been uploaded");
        }

        attachment.Status = AttachmentStatus.Ready;
        attachment.CompletedAt = DateTimeOffset.UtcNow;
        await _db.SaveChangesAsync(ct);
    }

    public async Task GetChunkAsync(
        Guid recipientDeviceId,
        Guid attachmentId,
        int chunkIndex,
        Stream destination,
        CancellationToken ct = default)
    {
        var attachment = await LoadFreshAsync(attachmentId, ct);
        await AssertCanDownloadAsync(attachment, recipientDeviceId, ct);
        if (attachment.Status != AttachmentStatus.Ready)
            throw new AttachmentConflictException("Attachment is not ready");
        if (chunkIndex < 0 || chunkIndex >= attachment.ChunkCount)
            throw new InvalidAttachmentRequestException("chunk index out of range");

        try
        {
            await _storage.GetChunkAsync(attachmentId, chunkIndex, destination, ct);
        }
        catch (FileNotFoundException)
        {
            throw new AttachmentNotFoundException();
        }
    }

    public async Task DownloadCompleteAsync(
        Guid recipientDeviceId,
        Guid attachmentId,
        CancellationToken ct = default)
    {
        var attachment = await _db.Set<Attachment>()
            .FirstOrDefaultAsync(a => a.Id == attachmentId, ct);
        if (attachment is null)
            return;
        await AssertCanDownloadAsync(attachment, recipientDeviceId, ct);
        await TrackedDownloadCompleteAsync(attachment, recipientDeviceId, ct);
    }

    /// <summary>
    /// BUG-03 option B (group) and BUG-04 (1:1): mark this device done; delete the blob only
    /// when no tracked recipient device that is still eligible (device active/pending; for
    /// groups the owner is still an active member) is outstanding. Serialised per attachment
    /// with a row lock so two concurrent last-completions can't both miss each other.
    /// </summary>
    private async Task TrackedDownloadCompleteAsync(Attachment attachment, Guid deviceId, CancellationToken ct)
    {
        var gid = attachment.GroupId;
        bool shouldDelete;
        await using (var tx = await _db.Database.BeginTransactionAsync(ct))
        {
            await _db.Database.ExecuteSqlInterpolatedAsync(
                $"""SELECT 1 FROM attachments WHERE "Id" = {attachment.Id} FOR UPDATE""", ct);

            var row = await _db.Set<AttachmentDownload>()
                .FirstOrDefaultAsync(d => d.AttachmentId == attachment.Id && d.DeviceId == deviceId, ct);
            if (row is null)
            {
                // Device linked / joined after send: allowed to download, but not tracked
                // and must not trigger deletion for others.
                await tx.CommitAsync(ct);
                return;
            }
            if (row.CompletedAt is null)
            {
                row.CompletedAt = DateTimeOffset.UtcNow;
                await _db.SaveChangesAsync(ct);
            }

            var outstanding = await _db.Set<AttachmentDownload>()
                .Where(d => d.AttachmentId == attachment.Id && d.CompletedAt == null)
                .Where(d => _db.Set<Device>().Any(dev => dev.Id == d.DeviceId && (dev.State == GdotChat.Domain.Enums.DeviceState.Active || dev.State == GdotChat.Domain.Enums.DeviceState.Pending)))
                .Where(d => gid == null || _db.Set<GroupMember>().Any(m =>
                    m.GroupId == gid && m.UserId == d.UserId && m.LeftAt == null))
                .AnyAsync(ct);
            shouldDelete = !outstanding;
            await tx.CommitAsync(ct);
        }

        if (shouldDelete)
            await DeleteStorageAndRowAsync(attachment, ct);
    }

    public async Task DeleteAsync(Guid senderDeviceId, Guid attachmentId, CancellationToken ct = default)
    {
        var attachment = await _db.Set<Attachment>()
            .FirstOrDefaultAsync(a => a.Id == attachmentId, ct);
        if (attachment is null)
            return;
        AssertSender(attachment, senderDeviceId);
        await DeleteStorageAndRowAsync(attachment, ct);
    }

    public async Task<int> PurgeExpiredAsync(CancellationToken ct = default)
    {
        var now = DateTimeOffset.UtcNow;
        var expired = await _db.Set<Attachment>()
            .Where(a => a.ExpiresAt < now)
            .ToListAsync(ct);
        foreach (var attachment in expired)
        {
            try
            {
                await _storage.DeleteAttachmentAsync(attachment.Id, attachment.ChunkCount, ct);
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "Failed to delete expired attachment objects {AttachmentId}", attachment.Id);
            }

            _db.Set<Attachment>().Remove(attachment);
        }

        if (expired.Count > 0)
            await _db.SaveChangesAsync(ct);
        return expired.Count;
    }

    private async Task DeleteStorageAndRowAsync(Attachment attachment, CancellationToken ct)
    {
        try
        {
            await _storage.DeleteAttachmentAsync(attachment.Id, attachment.ChunkCount, ct);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Partial attachment object delete for {AttachmentId}", attachment.Id);
        }

        var tracked = await _db.Set<Attachment>().FirstOrDefaultAsync(a => a.Id == attachment.Id, ct);
        if (tracked is not null)
        {
            _db.Set<Attachment>().Remove(tracked);
            await _db.SaveChangesAsync(ct);
        }
    }

    private async Task<Attachment> LoadFreshAsync(Guid attachmentId, CancellationToken ct)
    {
        var attachment = await _db.Set<Attachment>()
            .FirstOrDefaultAsync(a => a.Id == attachmentId, ct)
            ?? throw new AttachmentNotFoundException();
        if (attachment.ExpiresAt <= DateTimeOffset.UtcNow)
            throw new AttachmentNotFoundException();
        return attachment;
    }

    private static void AssertSender(Attachment attachment, Guid deviceId)
    {
        if (attachment.SenderDeviceId != deviceId)
            throw new ForbiddenDeviceException();
    }

    private async Task AssertPartyAsync(Attachment attachment, Guid deviceId, CancellationToken ct)
    {
        if (attachment.GroupId is Guid gid)
        {
            var userId = await _db.Set<Device>()
                .Where(d => d.Id == deviceId)
                .Select(d => (Guid?)d.UserId)
                .FirstOrDefaultAsync(ct)
                ?? throw new ForbiddenDeviceException();
            var ok = await _db.Set<GroupMember>()
                .AnyAsync(m => m.GroupId == gid && m.UserId == userId && m.LeftAt == null, ct);
            if (!ok && attachment.SenderDeviceId != deviceId)
                throw new ForbiddenDeviceException();
            return;
        }
        if (attachment.SenderDeviceId == deviceId)
            return;
        await AssertCanDownloadAsync(attachment, deviceId, ct);
    }

    private async Task AssertCanDownloadAsync(Attachment attachment, Guid deviceId, CancellationToken ct)
    {
        if (attachment.GroupId is Guid gid)
        {
            var userId = await _db.Set<Device>()
                .Where(d => d.Id == deviceId)
                .Select(d => (Guid?)d.UserId)
                .FirstOrDefaultAsync(ct)
                ?? throw new ForbiddenDeviceException();
            var ok = await _db.Set<GroupMember>()
                .AnyAsync(m => m.GroupId == gid && m.UserId == userId && m.LeftAt == null, ct);
            if (!ok)
                throw new ForbiddenDeviceException();
            return;
        }
        // 1:1 (BUG-04): any active/pending device of the contact or of the sender's user
        // (except the sending device itself, which already has the plaintext).
        if (attachment.SenderDeviceId == deviceId)
            throw new ForbiddenDeviceException();
        var senderUserId = await _db.Set<Device>()
            .Where(d => d.Id == attachment.SenderDeviceId)
            .Select(d => (Guid?)d.UserId)
            .FirstOrDefaultAsync(ct);
        var allowed = await _db.Set<Device>()
            .Where(DeviceDelivery.Deliverable(_identityClock.UtcNow))
            .AnyAsync(d => d.Id == deviceId
                           && (d.UserId == attachment.RecipientUserId || d.UserId == senderUserId), ct);
        if (!allowed)
            throw new ForbiddenDeviceException();
    }

    public static long ExpectedCiphertextLength(Attachment attachment, int chunkIndex)
    {
        var plain = PlainChunkLength(attachment.PlainSizeBytes, attachment.ChunkSizeBytes, chunkIndex, attachment.ChunkCount);
        return plain + AttachmentOptions.GcmTagBytes;
    }

    public static int PlainChunkLength(long plainSize, int chunkSize, int chunkIndex, int chunkCount)
    {
        if (chunkIndex < chunkCount - 1)
            return chunkSize;
        return (int)(plainSize - (long)chunkSize * (chunkCount - 1));
    }

    private static async Task DrainAsync(Stream body, CancellationToken ct)
    {
        var buffer = new byte[8192];
        while (await body.ReadAsync(buffer, ct) > 0)
        {
        }
    }
}