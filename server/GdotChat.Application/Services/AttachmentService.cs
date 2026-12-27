using GdotChat.Application.Validation;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Interfaces;
using System.Security.Cryptography;
using GdotChat.Application.Options;
using GdotChat.Application.SealedSender;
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
    private readonly SealedSenderOptions _sealedOptions;
    private readonly IFederationSigner? _federationSigner;
    private readonly IOptionsMonitor<FederationOptions>? _federationOptions;
    private readonly ILogger<AttachmentService> _logger;

    public AttachmentService(
        DbContext db,
        IAttachmentStorage storage,
        IOptions<AttachmentOptions> options,
        ILogger<AttachmentService> logger,
        GdotChat.Application.Identity.IdentityClock? identityClock = null,
        IOptions<SealedSenderOptions>? sealedOptions = null,
        IFederationSigner? federationSigner = null,
        IOptionsMonitor<FederationOptions>? federationOptions = null)
    {
        _identityClock = identityClock ?? GdotChat.Application.Identity.IdentityClock.System;
        _db = db;
        _storage = storage;
        _options = options.Value;
        _sealedOptions = sealedOptions?.Value ?? new SealedSenderOptions();
        _federationSigner = federationSigner;
        _federationOptions = federationOptions;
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
        else if (request.Federated)
        {
            // Round 9 Phase 9b: cross-server 1:1 attachment. Remote recipient is not in local users,
            // so RecipientUserId stays null (no local FK violation) and the blob is fetched via
            // signed S2S proxy using the capability token returned in CreateAttachmentResponse.
            recipients = (await _db.Set<Device>()
                    .Where(deliverable)
                    .Where(d => d.UserId == senderUserId && d.Id != senderDeviceId)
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

        var federationToken = _federationSigner is { IsConfigured: true }
            ? FederationAttachmentToken.Compute(_federationSigner, attachment.Id)
            : null;

        // PERF-10 follow-up: tell the uploader which server domain hosts the blob, but only when
        // federation is enabled (otherwise nobody can fetch it over S2S and clients stay unchanged).
        string? federationDomain = null;
        if (federationToken is not null
            && _federationOptions?.CurrentValue is { Enabled: true } fedOpts
            && FederationDomain.TryNormalize(fedOpts.ServerDomain, out var normalizedDomain))
        {
            federationDomain = normalizedDomain;
        }

        return new CreateAttachmentResponse(
            attachment.Id,
            attachment.ChunkSizeBytes,
            attachment.ChunkCount,
            attachment.ExpiresAt,
            federationToken,
            federationDomain);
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
        var attachment = await LoadFreshAsync(attachmentId, ct, track: true);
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
            .AsNoTracking()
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
            await _db.Database.ExecuteSqlAsync(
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
            .AsNoTracking()
            .FirstOrDefaultAsync(a => a.Id == attachmentId, ct);
        if (attachment is null)
            return;
        AssertSender(attachment, senderDeviceId);
        await DeleteStorageAndRowAsync(attachment, ct);
    }

    [AllowSaveChangesInLoop("Bounded batch purge (PERF-09): commits each deleted MinIO+DB batch and fallback token batch.")]
    public async Task<int> PurgeExpiredAsync(CancellationToken ct = default)
    {
        var now = DateTimeOffset.UtcNow;
        var batchSize = _options.PurgeBatchSize > 0 ? _options.PurgeBatchSize : 100;
        var totalDeleted = 0;
        var failedIds = new HashSet<Guid>();

        // PERF-09: bounded batches ordered by ExpiresAt; only delete DB rows whose MinIO
        // objects were deleted cleanly so transient S3 failures are retried without orphans.
        while (true)
        {
            ct.ThrowIfCancellationRequested();
            IQueryable<Attachment> query = _db.Set<Attachment>()
                .Where(a => a.ExpiresAt < now);
            if (failedIds.Count > 0)
                query = query.Where(a => !failedIds.Contains(a.Id));

            var batch = await query
                .OrderBy(a => a.ExpiresAt)
                .ThenBy(a => a.Id)
                .Take(batchSize)
                .ToListAsync(ct);

            if (batch.Count == 0)
                break;

            var succeeded = new List<Attachment>(batch.Count);
            foreach (var attachment in batch)
            {
                ct.ThrowIfCancellationRequested();
                try
                {
                    await _storage.DeleteAttachmentAsync(attachment.Id, attachment.ChunkCount, ct);
                    succeeded.Add(attachment);
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    throw;
                }
                catch (Exception ex)
                {
                    failedIds.Add(attachment.Id);
                    _logger.LogWarning(
                        ex,
                        "Failed to delete expired attachment objects {AttachmentId}; keeping DB row for retry",
                        attachment.Id);
                }
            }

            if (succeeded.Count > 0)
            {
                _db.Set<Attachment>().RemoveRange(succeeded);
                await _db.SaveChangesAsync(ct);
                totalDeleted += succeeded.Count;
            }

            // Stop this tick if an entire batch failed (storage likely unreachable) or we drained.
            if (succeeded.Count == 0 || batch.Count < batchSize || failedIds.Count >= 1000)
                break;
        }

        // PERF-09: purge expired AnonymousUploadToken rows in bounded SQL batches.
        var tokens = _db.Set<AnonymousUploadToken>();
        if (_db.Database.IsRelational())
        {
            while (true)
            {
                ct.ThrowIfCancellationRequested();
                var batchDeleted = await tokens
                    .Where(t => tokens
                        .Where(x => x.ExpiresAt < now)
                        .OrderBy(x => x.ExpiresAt)
                        .Select(x => x.Id)
                        .Take(batchSize)
                        .Contains(t.Id))
                    .ExecuteDeleteAsync(ct);

                if (batchDeleted < batchSize)
                    break;
            }
        }
        else
        {
            while (true)
            {
                ct.ThrowIfCancellationRequested();
                var expiredTokens = await tokens
                    .Where(t => t.ExpiresAt < now)
                    .OrderBy(t => t.ExpiresAt)
                    .Take(batchSize)
                    .ToListAsync(ct);

                if (expiredTokens.Count == 0)
                    break;

                tokens.RemoveRange(expiredTokens);
                await _db.SaveChangesAsync(ct);

                if (expiredTokens.Count < batchSize)
                    break;
            }
        }

        return totalDeleted;
    }


    public async Task<IssueUploadTokenResponse> IssueAnonymousUploadTokenAsync(
        Guid callerUserId,
        Guid callerDeviceId,
        IssueUploadTokenRequest request,
        CancellationToken ct = default)
    {
        if (request.SizeBytes <= 0)
            throw new InvalidAttachmentRequestException("sizeBytes must be positive");
        if (request.SizeBytes > _options.MaxSizeBytes)
            throw new AttachmentTooLargeException();

        var deliverable = DeviceDelivery.Deliverable(_identityClock.UtcNow);
        var callerOk = await _db.Set<Device>()
            .Where(deliverable)
            .AnyAsync(d => d.Id == callerDeviceId && d.UserId == callerUserId, ct);
        if (!callerOk)
            throw new ForbiddenDeviceException();

        if (request.GroupId is Guid gid)
        {
            var isMember = await _db.Set<GroupMember>()
                .AnyAsync(m => m.GroupId == gid && m.UserId == callerUserId && m.LeftAt == null, ct);
            if (!isMember)
                throw new ForbiddenDeviceException();
        }
        else if (request.RecipientUserId is Guid peer)
        {
            if (peer == callerUserId)
                throw new InvalidAttachmentRequestException("recipientUserId must be another user");
            var hasRecipientDevice = await _db.Set<Device>()
                .Where(deliverable)
                .AnyAsync(d => d.UserId == peer, ct);
            if (!hasRecipientDevice)
                throw new DeviceNotFoundException();
        }
        else
        {
            throw new InvalidAttachmentRequestException("recipientUserId or groupId is required");
        }

        var rawToken = RandomNumberGenerator.GetBytes(32);
        var tokenHash = SenderCertCodec.HashUploadToken(rawToken);
        var now = DateTimeOffset.UtcNow;
        var expiresAt = now.AddMinutes(Math.Clamp(_sealedOptions.UploadTokenTtlMinutes, 1, 60));

        // Deliberately stores NO caller user/device id.
        _db.Set<AnonymousUploadToken>().Add(new AnonymousUploadToken
        {
            Id = Guid.NewGuid(),
            TokenHash = tokenHash,
            RecipientUserId = request.GroupId is null ? request.RecipientUserId : null,
            GroupId = request.GroupId,
            MaxSizeBytes = request.SizeBytes,
            CreatedAt = now,
            ExpiresAt = expiresAt,
        });
        await _db.SaveChangesAsync(ct);

        return new IssueUploadTokenResponse(Convert.ToBase64String(rawToken), expiresAt);
    }

    public async Task<CreateAttachmentResponse> CreateAnonymousAsync(
        string uploadTokenBase64,
        CreateAttachmentRequest request,
        CancellationToken ct = default)
    {
        var tokenHash = ParseAndHashUploadToken(uploadTokenBase64);
        if (request.SizeBytes <= 0)
            throw new InvalidAttachmentRequestException("sizeBytes must be positive");
        if (request.SizeBytes > _options.MaxSizeBytes)
            throw new AttachmentTooLargeException();

        var now = DateTimeOffset.UtcNow;
        var token = await _db.Set<AnonymousUploadToken>()
            .FirstOrDefaultAsync(t => t.TokenHash == tokenHash, ct);
        if (token is null || token.UsedAt is not null || token.ExpiresAt <= now)
            throw new InvalidUploadTokenException();

        if (request.SizeBytes > token.MaxSizeBytes)
            throw new InvalidAttachmentRequestException("sizeBytes exceeds upload token limit");

        if (token.GroupId != request.GroupId || token.RecipientUserId != (request.GroupId is null ? request.RecipientUserId : null))
            throw new InvalidUploadTokenException();

        token.UsedAt = now;

        var deliverable = DeviceDelivery.Deliverable(_identityClock.UtcNow);
        List<(Guid DeviceId, Guid UserId)> recipients;
        if (token.GroupId is Guid gid)
        {
            recipients = (await _db.Set<Device>()
                    .Where(deliverable)
                    .Where(d => _db.Set<GroupMember>().Any(m =>
                        m.GroupId == gid && m.UserId == d.UserId && m.LeftAt == null))
                    .Select(d => new { d.Id, d.UserId })
                    .ToListAsync(ct))
                .Select(d => (d.Id, d.UserId))
                .ToList();
        }
        else
        {
            var peer = token.RecipientUserId!.Value;
            recipients = (await _db.Set<Device>()
                    .Where(deliverable)
                    .Where(d => d.UserId == peer)
                    .Select(d => new { d.Id, d.UserId })
                    .ToListAsync(ct))
                .Select(d => (d.Id, d.UserId))
                .ToList();
            if (recipients.Count == 0)
                throw new DeviceNotFoundException();
        }

        var chunkSize = _options.ChunkSizeBytes;
        var chunkCount = (int)((request.SizeBytes + chunkSize - 1) / chunkSize);
        var attachment = new Attachment
        {
            Id = Guid.NewGuid(),
            SenderDeviceId = null,
            Anonymous = true,
            UploadTokenHash = tokenHash,
            RecipientUserId = token.RecipientUserId,
            GroupId = token.GroupId,
            PlainSizeBytes = request.SizeBytes,
            ChunkSizeBytes = chunkSize,
            ChunkCount = chunkCount,
            Status = AttachmentStatus.Uploading,
            CreatedAt = now,
            ExpiresAt = now.AddDays(_options.TtlDays),
        };
        _db.Set<Attachment>().Add(attachment);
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
        await _db.SaveChangesAsync(ct);

        _logger.LogInformation(
            "Created anonymous attachment {AttachmentId}, size {Size}, chunks {Chunks}",
            attachment.Id,
            attachment.PlainSizeBytes,
            attachment.ChunkCount);

        return new CreateAttachmentResponse(
            attachment.Id,
            attachment.ChunkSizeBytes,
            attachment.ChunkCount,
            attachment.ExpiresAt);
    }

    public async Task<AttachmentStatusDto> GetAnonymousStatusAsync(
        string uploadTokenBase64,
        Guid attachmentId,
        CancellationToken ct = default)
    {
        var tokenHash = ParseAndHashUploadToken(uploadTokenBase64);
        var attachment = await LoadFreshAsync(attachmentId, ct);
        AssertAnonymousUploadToken(attachment, tokenHash);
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

    public async Task PutAnonymousChunkAsync(
        string uploadTokenBase64,
        Guid attachmentId,
        int chunkIndex,
        Stream body,
        long? contentLength,
        CancellationToken ct = default)
    {
        var tokenHash = ParseAndHashUploadToken(uploadTokenBase64);
        var attachment = await LoadFreshAsync(attachmentId, ct);
        AssertAnonymousUploadToken(attachment, tokenHash);
        if (attachment.Status != AttachmentStatus.Uploading)
            throw new AttachmentConflictException("Attachment is not accepting uploads");
        if (chunkIndex < 0 || chunkIndex >= attachment.ChunkCount)
            throw new InvalidAttachmentRequestException("chunk index out of range");

        var expected = ExpectedCiphertextLength(attachment, chunkIndex);
        if (contentLength is null)
            throw new InvalidAttachmentRequestException("Content-Length is required");
        if (contentLength.Value != expected)
        {
            await DrainAsync(body, ct);
            throw new InvalidAttachmentRequestException(
                $"Expected chunk length {expected} bytes, got {contentLength.Value}");
        }

        await _storage.PutChunkAsync(attachmentId, chunkIndex, body, expected, ct);
    }

    public async Task CompleteAnonymousAsync(
        string uploadTokenBase64,
        Guid attachmentId,
        CancellationToken ct = default)
    {
        var tokenHash = ParseAndHashUploadToken(uploadTokenBase64);
        var attachment = await LoadFreshAsync(attachmentId, ct, track: true);
        AssertAnonymousUploadToken(attachment, tokenHash);
        if (attachment.Status == AttachmentStatus.Ready)
            return;
        if (attachment.Status != AttachmentStatus.Uploading)
            throw new AttachmentConflictException("Attachment cannot be completed");

        var uploaded = await _storage.ListChunksAsync(attachmentId, attachment.ChunkCount, ct);
        var set = uploaded.Select(c => c.Index).ToHashSet();
        for (var i = 0; i < attachment.ChunkCount; i++)
        {
            if (!set.Contains(i))
                throw new AttachmentConflictException($"Missing chunk {i}");
        }

        attachment.Status = AttachmentStatus.Ready;
        attachment.CompletedAt = DateTimeOffset.UtcNow;
        attachment.UploadTokenHash = null; // Clear upload credential once complete
        await _db.SaveChangesAsync(ct);
    }

    public async Task DeleteAnonymousAsync(
        string uploadTokenBase64,
        Guid attachmentId,
        CancellationToken ct = default)
    {
        var tokenHash = ParseAndHashUploadToken(uploadTokenBase64);
        var attachment = await _db.Set<Attachment>()
            .AsNoTracking()
            .FirstOrDefaultAsync(a => a.Id == attachmentId, ct);
        if (attachment is null)
            return;
        AssertAnonymousUploadToken(attachment, tokenHash);
        await DeleteStorageAndRowAsync(attachment, ct);
    }

    private static byte[] ParseAndHashUploadToken(string uploadTokenBase64)
    {
        if (string.IsNullOrWhiteSpace(uploadTokenBase64))
            throw new InvalidUploadTokenException();
        byte[] raw;
        try { raw = Convert.FromBase64String(uploadTokenBase64); }
        catch (FormatException) { throw new InvalidUploadTokenException(); }
        if (raw.Length != 32)
            throw new InvalidUploadTokenException();
        return SenderCertCodec.HashUploadToken(raw);
    }

    private static void AssertAnonymousUploadToken(Attachment attachment, byte[] candidateHash)
    {
        if (!attachment.Anonymous || !SenderCertCodec.FixedTimeHashEquals(attachment.UploadTokenHash, candidateHash))
            throw new InvalidUploadTokenException();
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

    private async Task<Attachment> LoadFreshAsync(Guid attachmentId, CancellationToken ct, bool track = false)
    {
        var query = track ? _db.Set<Attachment>().AsTracking() : _db.Set<Attachment>().AsNoTracking();
        var attachment = await query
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
        if (attachment.SenderDeviceId is Guid sDevId)
        {
            if (sDevId == deviceId)
                throw new ForbiddenDeviceException();
        }
        Guid? senderUserId = attachment.SenderDeviceId is Guid sid
            ? await _db.Set<Device>()
                .Where(d => d.Id == sid)
                .Select(d => (Guid?)d.UserId)
                .FirstOrDefaultAsync(ct)
            : null;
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