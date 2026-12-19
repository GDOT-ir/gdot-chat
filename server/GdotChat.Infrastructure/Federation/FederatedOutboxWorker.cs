using GdotChat.Application.Options;
using GdotChat.Domain.Entities;
using GdotChat.Infrastructure.Persistence;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Npgsql;

namespace GdotChat.Infrastructure.Federation;

/// <summary>
/// Round 9 / PERF-03: background worker that delivers queued <c>federated_outbox</c> items with
/// exponential backoff and dead-lettering. Complete no-op when <c>Federation:Enabled</c> is false.
/// <list type="bullet">
/// <item>Rows are claimed in a short, single-statement transaction using <c>FOR UPDATE SKIP LOCKED</c>
/// with a per-peer cap, so multiple replicas never double-send and one backed-up peer cannot starve others.</item>
/// <item>Claimed rows get a <c>LockedUntil</c> lease; rows whose lease expires (crashed replica) are reclaimed.</item>
/// <item>No DB transaction is held during HTTP I/O. Distinct peers are dispatched in parallel
/// (bounded), items for the same peer stay FIFO, and each result is persisted immediately.</item>
/// <item>Delivered / dead-letter rows are purged in bounded batches after <c>OutboxRetentionDays</c>.</item>
/// </list>
/// </summary>
public sealed class FederatedOutboxWorker : BackgroundService
{
    internal const string StatusPending = "pending";
    internal const string StatusProcessing = "processing";
    internal const string StatusDelivered = "delivered";
    internal const string StatusDeadLetter = "dead_letter";

    private const string ClaimSql = """
        WITH ranked AS (
            SELECT "Id",
                   "NextAttemptAt",
                   ROW_NUMBER() OVER (PARTITION BY "TargetServerDomain" ORDER BY "NextAttemptAt", "CreatedAt", "Id") AS rn
            FROM federated_outbox
            WHERE ("Status" = 'pending' AND "NextAttemptAt" <= @now)
               OR ("Status" = 'processing' AND "LockedUntil" <= @now)
        ),
        claimed AS (
            SELECT o."Id"
            FROM federated_outbox o
            JOIN ranked r ON r."Id" = o."Id"
            WHERE r.rn <= @maxPerPeer
              AND ((o."Status" = 'pending' AND o."NextAttemptAt" <= @now)
                OR (o."Status" = 'processing' AND o."LockedUntil" <= @now))
            ORDER BY r."NextAttemptAt", o."CreatedAt", o."Id"
            LIMIT @batchSize
            FOR UPDATE OF o SKIP LOCKED
        )
        UPDATE federated_outbox o
        SET "Status" = 'processing',
            "LockedUntil" = @leaseUntil
        FROM claimed c
        WHERE o."Id" = c."Id"
        RETURNING o.*
        """;

    private readonly IServiceScopeFactory _scopeFactory;
    private readonly IOptionsMonitor<FederationOptions> _options;
    private readonly ILogger<FederatedOutboxWorker> _logger;
    private DateTimeOffset _lastPurgeUtc = DateTimeOffset.MinValue;

    public FederatedOutboxWorker(
        IServiceScopeFactory scopeFactory,
        IOptionsMonitor<FederationOptions> options,
        ILogger<FederatedOutboxWorker> logger)
    {
        _scopeFactory = scopeFactory;
        _options = options;
        _logger = logger;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (!_options.CurrentValue.Enabled)
        {
            _logger.LogDebug("FederatedOutboxWorker idle because Federation:Enabled is false.");
            return;
        }

        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                var interval = TimeSpan.FromMinutes(_options.CurrentValue.EffectiveOutboxPurgeIntervalMinutes);
                if (DateTimeOffset.UtcNow - _lastPurgeUtc >= interval)
                {
                    _lastPurgeUtc = DateTimeOffset.UtcNow;
                    await PurgeCompletedAsync(stoppingToken);
                }
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Unhandled error in FederatedOutboxWorker purge.");
            }

            try
            {
                await ProcessPendingBatchAsync(stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Unhandled error in FederatedOutboxWorker batch.");
            }

            var delayMs = Math.Clamp(_options.CurrentValue.OutboxPollIntervalMs, 250, 60_000);
            try
            {
                await Task.Delay(delayMs, stoppingToken);
            }
            catch (OperationCanceledException)
            {
                break;
            }
        }
    }

    /// <summary>Claims one fair batch, dispatches it per peer in parallel, and returns the number of items processed.</summary>
    public async Task<int> ProcessPendingBatchAsync(CancellationToken ct = default)
    {
        var opts = _options.CurrentValue;
        if (!opts.Enabled) return 0;

        var claimed = await ClaimBatchAsync(opts, ct);
        if (claimed.Count == 0) return 0;

        var groups = claimed
            .GroupBy(i => i.TargetServerDomain, StringComparer.Ordinal)
            .Select(g => g.OrderBy(i => i.NextAttemptAt).ThenBy(i => i.CreatedAt).ThenBy(i => i.Id).ToList())
            .ToList();

        using var gate = new SemaphoreSlim(opts.EffectiveOutboxMaxConcurrentPeers);
        var tasks = groups.Select(g => DispatchPeerGroupAsync(g, gate, opts, ct)).ToArray();
        var counts = await Task.WhenAll(tasks);
        return counts.Sum();
    }

    /// <summary>
    /// Atomically claims due rows (pending + expired leases) with a per-peer cap in one short statement.
    /// The row locks are released as soon as the statement commits — before any HTTP I/O.
    /// </summary>
    internal async Task<List<FederatedOutboxItem>> ClaimBatchAsync(FederationOptions opts, CancellationToken ct)
    {
        using var scope = _scopeFactory.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var now = DateTimeOffset.UtcNow;
        var leaseUntil = now.AddSeconds(opts.EffectiveOutboxLeaseSeconds);

        return await db.FederatedOutbox
            .FromSqlRaw(
                ClaimSql,
                new NpgsqlParameter("now", now),
                new NpgsqlParameter("maxPerPeer", opts.EffectiveOutboxMaxPerPeerPerBatch),
                new NpgsqlParameter("batchSize", opts.EffectiveOutboxBatchSize),
                new NpgsqlParameter("leaseUntil", leaseUntil))
            .AsNoTracking()
            .ToListAsync(ct);
    }

    private async Task<int> DispatchPeerGroupAsync(
        List<FederatedOutboxItem> items,
        SemaphoreSlim gate,
        FederationOptions opts,
        CancellationToken ct)
    {
        try
        {
            await gate.WaitAsync(ct);
        }
        catch (OperationCanceledException)
        {
            await ReleaseLeasesAsync(items, CancellationToken.None);
            return 0;
        }

        try
        {
            using var peerScope = _scopeFactory.CreateScope();
            var db = peerScope.ServiceProvider.GetRequiredService<AppDbContext>();
            var httpClient = peerScope.ServiceProvider.GetRequiredService<IFederationHttpClient>();
            var processed = 0;

            for (var idx = 0; idx < items.Count; idx++)
            {
                if (ct.IsCancellationRequested)
                {
                    await ReleaseLeasesAsync(items.Skip(idx), CancellationToken.None);
                    break;
                }

                var item = items[idx];
                try
                {
                    await ProcessItemAsync(db, httpClient, item, opts, ct);
                    processed++;
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    await ReleaseLeasesAsync(items.Skip(idx), CancellationToken.None);
                    break;
                }
                catch (Exception ex)
                {
                    // Leave the lease in place; the row is reclaimed after LockedUntil expires.
                    _logger.LogError(ex, "Failed to process federated outbox item {OutboxId} for {Peer}.", item.Id, item.TargetServerDomain);
                }
            }

            return processed;
        }
        finally
        {
            gate.Release();
        }
    }

    private static async Task ProcessItemAsync(
        AppDbContext db,
        IFederationHttpClient httpClient,
        FederatedOutboxItem item,
        FederationOptions opts,
        CancellationToken ct)
    {
        var now = DateTimeOffset.UtcNow;
        string status;
        string? lastError;
        var attempts = item.AttemptCount;
        var nextAttemptAt = item.NextAttemptAt;
        DateTimeOffset? completedAt = null;

        if (item.ExpiresAt <= now)
        {
            status = StatusDeadLetter;
            lastError = "Outbox item expired before delivery.";
            completedAt = now;
        }
        else
        {
            var result = await httpClient.SendSignedAsync(
                item.TargetServerDomain,
                HttpMethod.Post,
                item.EndpointPath,
                item.PayloadJson,
                item.IdempotencyKey,
                ct);

            attempts++;
            now = DateTimeOffset.UtcNow;

            if (result.IsSuccess)
            {
                status = StatusDelivered;
                lastError = null;
                completedAt = now;
            }
            else
            {
                var nonRetryable = result.StatusCode is 400 or 401 or 403 or 404 or 422;
                lastError = Truncate(result.ErrorMessage ?? $"HTTP {result.StatusCode}", 1024);
                if (nonRetryable || attempts >= Math.Max(1, opts.OutboxMaxAttempts))
                {
                    status = StatusDeadLetter;
                    completedAt = now;
                }
                else
                {
                    status = StatusPending;
                    var backoffSec = Math.Min(3600, 5 * (int)Math.Pow(2, Math.Min(attempts - 1, 10)));
                    nextAttemptAt = now.AddSeconds(backoffSec);
                }
            }
        }

        // Persist immediately (CancellationToken.None: the HTTP side-effect already happened).
        // Guarded by our lease so a replica that reclaimed an expired lease is never overwritten.
        var id = item.Id;
        var lease = item.LockedUntil;
        await db.FederatedOutbox
            .Where(o => o.Id == id && o.Status == StatusProcessing && o.LockedUntil == lease)
            .ExecuteUpdateAsync(s => s
                .SetProperty(o => o.Status, status)
                .SetProperty(o => o.LastError, lastError)
                .SetProperty(o => o.AttemptCount, attempts)
                .SetProperty(o => o.NextAttemptAt, nextAttemptAt)
                .SetProperty(o => o.LockedUntil, (DateTimeOffset?)null)
                .SetProperty(o => o.CompletedAt, completedAt),
                CancellationToken.None);
    }

    /// <summary>On graceful shutdown, hand unprocessed claimed rows back as "pending" so they are not stuck until lease expiry.</summary>
    private async Task ReleaseLeasesAsync(IEnumerable<FederatedOutboxItem> items, CancellationToken ct)
    {
        var ids = items.Select(i => i.Id).ToList();
        if (ids.Count == 0) return;
        try
        {
            using var scope = _scopeFactory.CreateScope();
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            await db.FederatedOutbox
                .Where(o => ids.Contains(o.Id) && o.Status == StatusProcessing)
                .ExecuteUpdateAsync(s => s
                    .SetProperty(o => o.Status, StatusPending)
                    .SetProperty(o => o.LockedUntil, (DateTimeOffset?)null), ct);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Could not release {Count} federated outbox leases; they will be reclaimed after lease expiry.", ids.Count);
        }
    }

    /// <summary>
    /// Deletes delivered / dead-letter rows older than <c>OutboxRetentionDays</c> in bounded SQL batches
    /// (no entity hydration). Legacy rows without <c>CompletedAt</c> fall back to <c>CreatedAt</c>.
    /// </summary>
    public async Task<int> PurgeCompletedAsync(CancellationToken ct = default)
    {
        var opts = _options.CurrentValue;
        var batchSize = opts.EffectiveOutboxPurgeBatchSize;
        var cutoff = DateTimeOffset.UtcNow.AddDays(-opts.EffectiveOutboxRetentionDays);
        var totalDeleted = 0;

        using var scope = _scopeFactory.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();

        while (true)
        {
            ct.ThrowIfCancellationRequested();
            var deleted = await db.FederatedOutbox
                .Where(o => (o.Status == StatusDelivered || o.Status == StatusDeadLetter)
                    && ((o.CompletedAt != null && o.CompletedAt < cutoff)
                        || (o.CompletedAt == null && o.CreatedAt < cutoff)))
                .OrderBy(o => o.Id)
                .Take(batchSize)
                .ExecuteDeleteAsync(ct);
            totalDeleted += deleted;
            if (deleted < batchSize) break;
        }

        if (totalDeleted > 0)
            _logger.LogInformation("Purged {Count} completed federated outbox rows", totalDeleted);

        return totalDeleted;
    }

    private static string Truncate(string value, int max) => value.Length <= max ? value : value[..max];
}
