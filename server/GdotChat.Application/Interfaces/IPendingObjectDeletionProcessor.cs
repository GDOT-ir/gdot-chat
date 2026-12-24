namespace GdotChat.Application.Interfaces;

public sealed record PendingObjectDeletionResult(int Deleted, int Failed);

/// <summary>
/// SEC-25: claims and processes durable <c>pending_object_deletions</c> outbox rows.
/// Safe across multiple replicas via PostgreSQL <c>FOR UPDATE SKIP LOCKED</c>.
/// </summary>
public interface IPendingObjectDeletionProcessor
{
    /// <summary>Processes up to <paramref name="batchSize"/> due rows whose NextRetryAt is at or before now.</summary>
    Task<PendingObjectDeletionResult> ProcessDueBatchAsync(int batchSize = 50, CancellationToken ct = default);

    /// <summary>
    /// Immediately attempts to drain the specified newly-enqueued outbox rows (fast path after
    /// committing a transaction). Failed rows remain persisted with exponential backoff for retry.
    /// </summary>
    Task<PendingObjectDeletionResult> DrainIdsAsync(IReadOnlyCollection<Guid> outboxIds, CancellationToken ct = default);
}
