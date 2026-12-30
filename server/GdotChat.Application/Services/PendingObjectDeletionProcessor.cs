using GdotChat.Application.Interfaces;
using GdotChat.Domain.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;

namespace GdotChat.Application.Services;

/// <summary>
/// SEC-25: durable retry processor for <see cref="PendingObjectDeletion"/> outbox rows.
/// Uses PostgreSQL <c>FOR UPDATE SKIP LOCKED</c> so multiple API replicas never collide.
/// Already-missing objects are treated as deleted (idempotent). Transient errors increment
/// <see cref="PendingObjectDeletion.Attempts"/> and push <see cref="PendingObjectDeletion.NextRetryAt"/>
/// forward using exponential backoff (1m, 5m, 15m, 1h, capped at 6h).
/// </summary>
public sealed class PendingObjectDeletionProcessor : IPendingObjectDeletionProcessor
{
    public const int MaxErrorLength = 500;
    public const int DefaultBatchSize = 50;
    public const int ErrorLogAttemptThreshold = 10;
    public static readonly TimeSpan ErrorLogAgeThreshold = TimeSpan.FromHours(24);

    private static readonly TimeSpan[] BackoffSchedule =
    [
        TimeSpan.FromMinutes(1),
        TimeSpan.FromMinutes(5),
        TimeSpan.FromMinutes(15),
        TimeSpan.FromHours(1),
        TimeSpan.FromHours(6),
    ];

    private readonly DbContext _db;
    private readonly IAttachmentStorage _storage;
    private readonly IProfilePhotoStorage? _profilePhotoStorage;
    private readonly ILogger<PendingObjectDeletionProcessor> _logger;

    public PendingObjectDeletionProcessor(
        DbContext db,
        IAttachmentStorage storage,
        ILogger<PendingObjectDeletionProcessor> logger,
        IProfilePhotoStorage? profilePhotoStorage = null)
    {
        _db = db;
        _storage = storage;
        _logger = logger;
        _profilePhotoStorage = profilePhotoStorage ?? (storage as IProfilePhotoStorage);
    }

    public async Task<PendingObjectDeletionResult> ProcessDueBatchAsync(
        int batchSize = DefaultBatchSize,
        CancellationToken ct = default)
    {
        var limit = Math.Clamp(batchSize, 1, 500);
        var now = DateTimeOffset.UtcNow;

        await using var tx = await _db.Database.BeginTransactionAsync(ct);
        var rows = await _db.Set<PendingObjectDeletion>()
            .FromSql($"""
                SELECT * FROM pending_object_deletions
                WHERE "NextRetryAt" <= {now}
                ORDER BY "NextRetryAt", "CreatedAt", "Id"
                LIMIT {limit}
                FOR UPDATE SKIP LOCKED
                """)
            .AsTracking()
            .ToListAsync(ct);

        if (rows.Count == 0)
        {
            await tx.CommitAsync(ct);
            return new PendingObjectDeletionResult(0, 0);
        }

        var result = await ExecuteRowsAsync(rows, now, ct);
        await _db.SaveChangesAsync(ct);
        await tx.CommitAsync(ct);
        return result;
    }

    public async Task<PendingObjectDeletionResult> DrainIdsAsync(
        IReadOnlyCollection<Guid> outboxIds,
        CancellationToken ct = default)
    {
        if (outboxIds.Count == 0)
            return new PendingObjectDeletionResult(0, 0);

        var ids = outboxIds.Distinct().ToArray();
        var now = DateTimeOffset.UtcNow;

        await using var tx = await _db.Database.BeginTransactionAsync(ct);
        var rows = await _db.Set<PendingObjectDeletion>()
            .FromSql($"""
                SELECT * FROM pending_object_deletions
                WHERE "Id" = ANY({ids})
                ORDER BY "NextRetryAt", "CreatedAt", "Id"
                FOR UPDATE SKIP LOCKED
                """)
            .AsTracking()
            .ToListAsync(ct);

        if (rows.Count == 0)
        {
            await tx.CommitAsync(ct);
            return new PendingObjectDeletionResult(0, 0);
        }

        var result = await ExecuteRowsAsync(rows, now, ct);
        await _db.SaveChangesAsync(ct);
        await tx.CommitAsync(ct);
        return result;
    }

    private async Task<PendingObjectDeletionResult> ExecuteRowsAsync(
        List<PendingObjectDeletion> rows,
        DateTimeOffset now,
        CancellationToken ct)
    {
        var deleted = 0;
        var failed = 0;

        foreach (var row in rows)
        {
            ct.ThrowIfCancellationRequested();
            try
            {
                if (row.Reason.Contains("profile_photo", StringComparison.OrdinalIgnoreCase))
                {
                    if (_profilePhotoStorage is not null)
                        await _profilePhotoStorage.DeleteAsync(row.ObjectId, ct);
                }
                else if (row.ChunkCount > 0)
                {
                    await _storage.DeleteAttachmentAsync(row.ObjectId, row.ChunkCount, ct);
                }

                _db.Set<PendingObjectDeletion>().Remove(row);
                deleted++;
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception ex) when (ex is FileNotFoundException or KeyNotFoundException)
            {
                // Object already removed from storage — idempotent completion.
                _db.Set<PendingObjectDeletion>().Remove(row);
                deleted++;
            }
            catch (Exception ex)
            {
                failed++;
                row.Attempts++;
                row.NextRetryAt = now + ComputeBackoff(row.Attempts);
                row.LastError = TruncateError(ex);

                var age = now - row.CreatedAt;
                if (row.Attempts >= ErrorLogAttemptThreshold || age >= ErrorLogAgeThreshold)
                {
                    _logger.LogError(
                        ex,
                        "SEC-25: stuck object deletion for {ObjectId} (reason={Reason}, attempts={Attempts}, ageHours={AgeHours:F1}); next retry at {NextRetryAt}",
                        row.ObjectId,
                        row.Reason,
                        row.Attempts,
                        age.TotalHours,
                        row.NextRetryAt);
                }
                else
                {
                    _logger.LogWarning(
                        ex,
                        "SEC-25: failed object deletion for {ObjectId} (reason={Reason}, attempts={Attempts}); next retry at {NextRetryAt}",
                        row.ObjectId,
                        row.Reason,
                        row.Attempts,
                        row.NextRetryAt);
                }
            }
        }

        return new PendingObjectDeletionResult(deleted, failed);
    }

    /// <summary>
    /// Exponential backoff schedule: 1m (1st failure), 5m (2nd), 15m (3rd), 1h (4th), 6h (5th+ cap).
    /// </summary>
    public static TimeSpan ComputeBackoff(int attempts)
    {
        if (attempts <= 0)
            return BackoffSchedule[0];
        var index = Math.Min(attempts - 1, BackoffSchedule.Length - 1);
        return BackoffSchedule[index];
    }

    /// <summary>Formats an exception cleanly without stack trace bloat and truncates to <see cref="MaxErrorLength"/> chars.</summary>
    public static string TruncateError(Exception ex)
    {
        var raw = string.IsNullOrWhiteSpace(ex.Message)
            ? ex.GetType().Name
            : $"{ex.GetType().Name}: {ex.Message}";
        return raw.Length <= MaxErrorLength ? raw : raw[..MaxErrorLength];
    }
}
