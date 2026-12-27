using GdotChat.Application.Validation;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Domain.Exceptions;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace GdotChat.Application.Services;

/// <summary>
/// Phase 3 round 1b — chat-history relay. Rules:
///  - only an ACTIVE (deliverable) device may create a blob, and only for ANOTHER deliverable
///    device of the same user (never another account, never a pending device);
///  - only the creating device may upload / complete; only the named recipient may download;
///  - the recipient's download-complete deletes the blob at once; either side may delete it;
///  - everything left over is purged after TtlHours (24 h).
/// The bytes are opaque (encrypted on the phone with keys the server never sees).
/// </summary>
public class HistoryBlobService : IHistoryBlobService
{
    private readonly DbContext _db;
    private readonly IAttachmentStorage _storage;
    private readonly HistoryBlobOptions _options;
    private readonly ILogger<HistoryBlobService> _logger;
    private readonly IdentityClock _clock;

    public HistoryBlobService(
        DbContext db,
        IAttachmentStorage storage,
        IOptions<HistoryBlobOptions> options,
        ILogger<HistoryBlobService> logger,
        IdentityClock? clock = null)
    {
        _db = db;
        _storage = storage;
        _options = options.Value;
        _logger = logger;
        _clock = clock ?? IdentityClock.System;
    }

    public async Task<CreateHistoryBlobResponse> CreateAsync(Guid senderDeviceId, CreateHistoryBlobRequest request, CancellationToken ct = default)
    {
        if (request.SizeBytes <= 0)
            throw new InvalidAttachmentRequestException("sizeBytes must be positive");
        if (request.SizeBytes > _options.MaxSizeBytes)
            throw new AttachmentTooLargeException();
        if (request.RecipientDeviceId == senderDeviceId)
            throw new InvalidAttachmentRequestException("recipientDeviceId must be another device");

        var now = _clock.UtcNow;
        var sender = await _db.Set<Device>().AsNoTracking().FirstOrDefaultAsync(d => d.Id == senderDeviceId, ct)
            ?? throw new ForbiddenDeviceException();
        if (!DeviceDelivery.IsDeliverable(sender, now))
            throw new ForbiddenDeviceException();
        var recipient = await _db.Set<Device>().AsNoTracking().FirstOrDefaultAsync(d => d.Id == request.RecipientDeviceId, ct);
        // Another account's device, a pending / revoked device or an unknown id: all the same 403.
        if (recipient is null || recipient.UserId != sender.UserId || !DeviceDelivery.IsDeliverable(recipient, now))
            throw new ForbiddenDeviceException();

        var active = await _db.Set<HistoryBlob>()
            .CountAsync(b => b.SenderDeviceId == senderDeviceId && b.ExpiresAt > now, ct);
        if (active >= _options.MaxActivePerDevice)
            throw new AttachmentConflictException("Too many unfinished history segments");

        var chunkSize = _options.ChunkSizeBytes;
        var chunkCount = (int)((request.SizeBytes + chunkSize - 1) / chunkSize);
        var blob = new HistoryBlob
        {
            Id = Guid.NewGuid(),
            UserId = sender.UserId,
            SenderDeviceId = senderDeviceId,
            RecipientDeviceId = recipient.Id,
            SizeBytes = request.SizeBytes,
            ChunkSizeBytes = chunkSize,
            ChunkCount = chunkCount,
            Status = AttachmentStatus.Uploading,
            CreatedAt = now,
            ExpiresAt = now.AddHours(Math.Max(1, _options.TtlHours)),
        };
        _db.Set<HistoryBlob>().Add(blob);
        await _db.SaveChangesAsync(ct);
        return new CreateHistoryBlobResponse(blob.Id, chunkSize, chunkCount, blob.ExpiresAt);
    }

    public async Task PutChunkAsync(Guid senderDeviceId, Guid blobId, int chunkIndex, Stream body, long? contentLength, CancellationToken ct = default)
    {
        var blob = await LoadFreshAsync(blobId, ct);
        if (blob.SenderDeviceId != senderDeviceId)
            throw new ForbiddenDeviceException();
        if (blob.Status != AttachmentStatus.Uploading)
            throw new AttachmentConflictException("History segment is not accepting uploads");
        if (chunkIndex < 0 || chunkIndex >= blob.ChunkCount)
            throw new InvalidAttachmentRequestException("chunk index out of range");
        var expected = ChunkLength(blob, chunkIndex);
        if (contentLength is null)
            throw new InvalidAttachmentRequestException("Content-Length is required");
        if (contentLength.Value != expected)
            throw new InvalidAttachmentRequestException("chunk size is invalid");
        if (await _storage.GetChunkSizeAsync(blobId, chunkIndex, ct) == expected)
        {
            await DrainAsync(body, ct);
            return;
        }
        await _storage.PutChunkAsync(blobId, chunkIndex, body, expected, ct);
    }

    public async Task CompleteAsync(Guid senderDeviceId, Guid blobId, CancellationToken ct = default)
    {
        var blob = await LoadFreshAsync(blobId, ct, track: true);
        if (blob.SenderDeviceId != senderDeviceId)
            throw new ForbiddenDeviceException();
        if (blob.Status == AttachmentStatus.Ready)
            return;
        var chunks = await _storage.ListChunksAsync(blobId, blob.ChunkCount, ct);
        var byIndex = chunks.ToDictionary(c => c.Index, c => c.SizeBytes);
        for (var i = 0; i < blob.ChunkCount; i++)
        {
            if (!byIndex.TryGetValue(i, out var size) || size != ChunkLength(blob, i))
                throw new AttachmentConflictException("Not all chunks have been uploaded");
        }
        blob.Status = AttachmentStatus.Ready;
        blob.CompletedAt = _clock.UtcNow;
        await _db.SaveChangesAsync(ct);
    }

    public async Task GetChunkAsync(Guid recipientDeviceId, Guid blobId, int chunkIndex, Stream destination, CancellationToken ct = default)
    {
        var blob = await LoadFreshAsync(blobId, ct);
        await AssertRecipientAsync(blob, recipientDeviceId, ct);
        if (blob.Status != AttachmentStatus.Ready)
            throw new AttachmentConflictException("History segment is not ready");
        if (chunkIndex < 0 || chunkIndex >= blob.ChunkCount)
            throw new InvalidAttachmentRequestException("chunk index out of range");
        try
        {
            await _storage.GetChunkAsync(blobId, chunkIndex, destination, ct);
        }
        catch (FileNotFoundException)
        {
            throw new AttachmentNotFoundException();
        }
    }

    public async Task DownloadCompleteAsync(Guid recipientDeviceId, Guid blobId, CancellationToken ct = default)
    {
        var blob = await _db.Set<HistoryBlob>().FirstOrDefaultAsync(b => b.Id == blobId, ct);
        if (blob is null)
            return;
        if (blob.RecipientDeviceId != recipientDeviceId)
            throw new ForbiddenDeviceException();
        await DeleteStorageAndRowAsync(blob, ct);
    }

    public async Task DeleteAsync(Guid callerDeviceId, Guid blobId, CancellationToken ct = default)
    {
        var blob = await _db.Set<HistoryBlob>().FirstOrDefaultAsync(b => b.Id == blobId, ct);
        if (blob is null)
            return;
        if (blob.SenderDeviceId != callerDeviceId && blob.RecipientDeviceId != callerDeviceId)
            throw new ForbiddenDeviceException();
        await DeleteStorageAndRowAsync(blob, ct);
    }

    [AllowSaveChangesInLoop("Bounded batch purge (PERF-09): commits each deleted MinIO+DB batch so partial failures stay retryable.")]
    public async Task<int> PurgeExpiredAsync(CancellationToken ct = default)
    {
        var now = _clock.UtcNow;
        var batchSize = _options.PurgeBatchSize > 0 ? _options.PurgeBatchSize : 100;
        var totalDeleted = 0;
        var failedIds = new HashSet<Guid>();

        // PERF-09: bounded batches ordered by ExpiresAt; only delete DB rows whose MinIO
        // objects were deleted cleanly so transient S3 failures are retried without orphans.
        while (true)
        {
            ct.ThrowIfCancellationRequested();
            IQueryable<HistoryBlob> query = _db.Set<HistoryBlob>()
                .Where(b => b.ExpiresAt <= now);
            if (failedIds.Count > 0)
                query = query.Where(b => !failedIds.Contains(b.Id));

            var batch = await query
                .OrderBy(b => b.ExpiresAt)
                .ThenBy(b => b.Id)
                .Take(batchSize)
                .ToListAsync(ct);

            if (batch.Count == 0)
                break;

            var succeeded = new List<HistoryBlob>(batch.Count);
            foreach (var blob in batch)
            {
                ct.ThrowIfCancellationRequested();
                try
                {
                    await _storage.DeleteAttachmentAsync(blob.Id, blob.ChunkCount, ct);
                    succeeded.Add(blob);
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    throw;
                }
                catch (Exception ex)
                {
                    failedIds.Add(blob.Id);
                    _logger.LogWarning(
                        ex,
                        "Failed to delete expired history segment objects {BlobId}; keeping DB row for retry",
                        blob.Id);
                }
            }

            if (succeeded.Count > 0)
            {
                _db.Set<HistoryBlob>().RemoveRange(succeeded);
                await _db.SaveChangesAsync(ct);
                totalDeleted += succeeded.Count;
            }

            if (succeeded.Count == 0 || batch.Count < batchSize || failedIds.Count >= 1000)
                break;
        }

        return totalDeleted;
    }

    /// <summary>Piece i: ChunkSizeBytes, the last one the remainder (opaque bytes, no tag math).</summary>
    public static long ChunkLength(HistoryBlob blob, int chunkIndex) =>
        chunkIndex < blob.ChunkCount - 1
            ? blob.ChunkSizeBytes
            : blob.SizeBytes - (long)blob.ChunkSizeBytes * (blob.ChunkCount - 1);

    private async Task AssertRecipientAsync(HistoryBlob blob, Guid deviceId, CancellationToken ct)
    {
        if (blob.RecipientDeviceId != deviceId)
            throw new ForbiddenDeviceException();
        var device = await _db.Set<Device>().AsNoTracking().FirstOrDefaultAsync(d => d.Id == deviceId, ct);
        // Revoked (or vetoed) since the blob was made: nothing more is served.
        if (device is null || !DeviceDelivery.IsDeliverable(device, _clock.UtcNow))
            throw new ForbiddenDeviceException();
    }

    private async Task<HistoryBlob> LoadFreshAsync(Guid blobId, CancellationToken ct, bool track = false)
    {
        var query = track ? _db.Set<HistoryBlob>().AsTracking() : _db.Set<HistoryBlob>().AsNoTracking();
        var blob = await query.FirstOrDefaultAsync(b => b.Id == blobId, ct)
            ?? throw new AttachmentNotFoundException();
        if (blob.ExpiresAt <= _clock.UtcNow)
            throw new AttachmentNotFoundException();
        return blob;
    }

    private async Task DeleteStorageAndRowAsync(HistoryBlob blob, CancellationToken ct)
    {
        try
        {
            await _storage.DeleteAttachmentAsync(blob.Id, blob.ChunkCount, ct);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex) when (ex is FileNotFoundException or KeyNotFoundException)
        {
            // FEAT-58: the objects are already gone from storage; removing the row is safe.
        }
        catch (Exception ex)
        {
            // FEAT-58: same rule as PurgeExpiredAsync — keep the DB row when storage deletion fails
            // so the expiry purge retries later instead of orphaning encrypted chunks in storage.
            _logger.LogWarning(ex, "Failed to delete history segment objects {BlobId}; keeping DB row for retry", blob.Id);
            return;
        }
        _db.Set<HistoryBlob>().Remove(blob);
        await _db.SaveChangesAsync(ct);
    }

    private static async Task DrainAsync(Stream body, CancellationToken ct)
    {
        var buffer = new byte[8192];
        while (await body.ReadAsync(buffer, ct) > 0)
        {
        }
    }
}
