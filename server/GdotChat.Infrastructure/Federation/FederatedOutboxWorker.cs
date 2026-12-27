using System.Collections.Concurrent;
using System.Text.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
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
/// Round 9 / PERF-03 / D-04 Option A+: background worker that delivers queued <c>federated_outbox</c>
/// items with exponential backoff, dead-lettering, direct-first delivery, destination-encrypted
/// multi-hop relay failover (with disjoint dual-path + black-hole receipt monitoring), mid-flight
/// rerouting for transit envelopes, and batched retention purges for outbox + relay replay tables.
/// </summary>
public sealed class FederatedOutboxWorker : BackgroundService
{
    public const string StatusPending = "pending";
    internal const string StatusProcessing = "processing";
    internal const string StatusDelivered = "delivered";
    internal const string StatusDeadLetter = "dead_letter";

    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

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
    private readonly Func<DateTimeOffset> _utcNow;
    private readonly ConcurrentDictionary<(string Peer, Guid GroupId), DateTimeOffset> _resyncWindowEndsAt = new();
    private DateTimeOffset _lastPurgeUtc = DateTimeOffset.MinValue;

    public FederatedOutboxWorker(
        IServiceScopeFactory scopeFactory,
        IOptionsMonitor<FederationOptions> options,
        ILogger<FederatedOutboxWorker> logger,
        Func<DateTimeOffset>? utcNow = null)
    {
        _scopeFactory = scopeFactory;
        _options = options;
        _logger = logger;
        _utcNow = utcNow ?? (() => DateTimeOffset.UtcNow);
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

        // Sweep expired pending relay receipts before claiming so black-hole routes trip promptly.
        if (opts.Relay.Enabled)
        {
            using var sweepScope = _scopeFactory.CreateScope();
            var routingTable = sweepScope.ServiceProvider.GetService<IMeshRoutingTable>();
            routingTable?.SweepExpiredReceipts();
        }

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
        var now = _utcNow();
        var leaseUntil = now.AddSeconds(opts.EffectiveOutboxLeaseSeconds);

        return await db.FederatedOutbox
            .FromSqlRaw(
                ClaimSql,
                new NpgsqlParameter("now", now),
                new NpgsqlParameter("maxPerPeer", opts.EffectiveOutboxMaxPerPeerPerBatch),
                new NpgsqlParameter("batchSize", opts.EffectiveOutboxBatchSize),
                new NpgsqlParameter("leaseUntil", leaseUntil))
            .AsNoTracking()
            // perf-guard-allow: sql-limit (ClaimSql enforces LIMIT @batchSize inside UPDATE ... RETURNING)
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
            var routingTable = peerScope.ServiceProvider.GetService<IMeshRoutingTable>();
            var signer = peerScope.ServiceProvider.GetService<IFederationSigner>();
            var peerRegistry = peerScope.ServiceProvider.GetService<IFederationPeerRegistry>();
            var circuitBreaker = peerScope.ServiceProvider.GetService<IPeerCircuitBreaker>();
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
                    await ProcessItemAsync(db, httpClient, routingTable, signer, peerRegistry, circuitBreaker, item, opts, ct);
                    processed++;
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    await ReleaseLeasesAsync(items.Skip(idx), CancellationToken.None);
                    break;
                }
                catch (Exception ex)
                {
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

    private async Task ProcessItemAsync(
        AppDbContext db,
        IFederationHttpClient httpClient,
        IMeshRoutingTable? routingTable,
        IFederationSigner? signer,
        IFederationPeerRegistry? peerRegistry,
        IPeerCircuitBreaker? circuitBreaker,
        FederatedOutboxItem item,
        FederationOptions opts,
        CancellationToken ct)
    {
        var now = _utcNow();
        string status;
        string? lastError;
        var attempts = item.AttemptCount;
        var nextAttemptAt = item.NextAttemptAt;
        string? usedNextHop = item.NextHopDomain;
        Guid? usedRelayId = item.RelayId;
        DateTimeOffset? completedAt = null;

        if (item.ExpiresAt <= now)
        {
            status = StatusDeadLetter;
            lastError = "Outbox item expired before delivery.";
            completedAt = now;
        }
        else if (item.IsRelayEnvelope)
        {
            (status, lastError, attempts, nextAttemptAt, completedAt, usedNextHop) =
                await ProcessTransitRelayItemAsync(httpClient, routingTable, peerRegistry, circuitBreaker, item, opts, now, ct);
        }
        else
        {
            (status, lastError, attempts, nextAttemptAt, completedAt, usedNextHop, usedRelayId) =
                await ProcessDirectOrFailoverItemAsync(db, httpClient, routingTable, signer, peerRegistry, circuitBreaker, item, opts, now, ct);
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
                .SetProperty(o => o.NextHopDomain, usedNextHop)
                .SetProperty(o => o.RelayId, usedRelayId)
                .SetProperty(o => o.LockedUntil, (DateTimeOffset?)null)
                .SetProperty(o => o.CompletedAt, completedAt),
                CancellationToken.None);
    }

    private async Task<(string Status, string? LastError, int Attempts, DateTimeOffset NextAttemptAt, DateTimeOffset? CompletedAt, string? NextHop, Guid? RelayId)>
        ProcessDirectOrFailoverItemAsync(
            AppDbContext db,
            IFederationHttpClient httpClient,
            IMeshRoutingTable? routingTable,
            IFederationSigner? signer,
            IFederationPeerRegistry? peerRegistry,
            IPeerCircuitBreaker? circuitBreaker,
            FederatedOutboxItem item,
            FederationOptions opts,
            DateTimeOffset now,
            CancellationToken ct)
    {
        var attempts = item.AttemptCount;
        var directBreakerOpen = circuitBreaker?.IsOpen(item.TargetServerDomain) == true;
        S2SHttpResult? directResult = null;

        if (!directBreakerOpen)
        {
            directResult = await httpClient.SendSignedAsync(
                item.TargetServerDomain,
                HttpMethod.Post,
                item.EndpointPath,
                item.PayloadJson,
                item.IdempotencyKey,
                ct);

            attempts++;
            if (directResult.IsSuccess)
            {
                return (StatusDelivered, null, attempts, item.NextAttemptAt, _utcNow(), null, item.RelayId);
            }

            // SEC-90 Option B: exact 403 GROUP_NOT_SYNCED is retryable with exponential backoff + deduped group re-sync.
            // All other 403 responses stay strictly non-retryable (dead_letter).
            if (GroupNotSyncedRetryPolicy.IsExactGroupNotSynced(directResult.StatusCode, directResult.ResponseBody))
            {
                return await HandleGroupNotSyncedAsync(
                    db, httpClient, routingTable, signer, peerRegistry, circuitBreaker,
                    item, opts, attempts, now, item.NextHopDomain, item.RelayId, ct);
            }

            // GAP 2: HTTP 409 from a peer is retryable ONCE to ride out transient concurrent group-sync races.
            // A second 409 dead-letters the item so persistent conflicts never spin until OutboxMaxAttempts.
            if (directResult.StatusCode == 409)
            {
                var err409 = Truncate(directResult.ErrorMessage ?? "HTTP 409", 1024);
                if (attempts <= 1 && item.ExpiresAt > now && attempts < Math.Max(1, opts.OutboxMaxAttempts))
                {
                    var backoff409 = GroupNotSyncedRetryPolicy.ComputeBackoff(attempts);
                    return (StatusPending, err409, attempts, now.Add(backoff409), null, item.NextHopDomain, item.RelayId);
                }
                return (StatusDeadLetter, err409, attempts, item.NextAttemptAt, _utcNow(), null, item.RelayId);
            }

            var nonRetryable = directResult.StatusCode is 400 or 401 or 403 or 404 or 422 or 507;
            if (nonRetryable)
            {
                var err = Truncate(directResult.ErrorMessage ?? $"HTTP {directResult.StatusCode}", 1024);
                return (StatusDeadLetter, err, attempts, item.NextAttemptAt, _utcNow(), null, item.RelayId);
            }
        }
        else
        {
            attempts++;
        }

        // Direct delivery failed (or direct breaker is open). Fail over to destination-encrypted multi-hop relay if enabled!
        if (opts.Relay.Enabled &&
            routingTable is not null &&
            signer is not null &&
            signer.IsConfigured &&
            peerRegistry is not null &&
            RelayEnvelopeCrypto.IsAllowedTargetPath(item.EndpointPath))
        {
            var destPeer = peerRegistry.GetEnabledPeer(item.TargetServerDomain);
            if (destPeer is not null && !string.IsNullOrWhiteSpace(destPeer.RelayEncryptionPublicKey))
            {
                var candidates = routingTable.SelectRelayCandidates(
                    item.TargetServerDomain,
                    maxCandidates: opts.Relay.EffectiveMaxDisjointFailoverPaths);

                if (candidates.Count > 0)
                {
                    var normOrigin = FederationDomain.NormalizeOrThrow(opts.ServerDomain, nameof(opts.ServerDomain));
                    var normDest = FederationDomain.NormalizeOrThrow(item.TargetServerDomain, nameof(item.TargetServerDomain));
                    var remainingTtl = item.ExpiresAt - DateTimeOffset.UtcNow;
                    var effectiveTtl = remainingTtl > TimeSpan.FromMinutes(1)
                        ? TimeSpan.FromTicks(Math.Min(remainingTtl.Ticks, TimeSpan.FromSeconds(opts.Relay.EffectiveEnvelopeTtlSeconds).Ticks))
                        : TimeSpan.FromSeconds(opts.Relay.EffectiveEnvelopeTtlSeconds);

                    var relayId = item.RelayId ?? Guid.NewGuid();
                    var outer = RelayEnvelopeCrypto.Seal(
                        originSigner: signer,
                        originDomain: normOrigin,
                        destinationDomain: normDest,
                        destinationRelayEncryptionPublicKeyBase64: destPeer.RelayEncryptionPublicKey,
                        targetPath: item.EndpointPath,
                        payloadJson: item.PayloadJson,
                        maxHops: opts.Relay.EffectiveMaxHops,
                        ttl: effectiveTtl,
                        relayId: relayId);

                    var outerJson = JsonSerializer.Serialize(outer, JsonOptions);

                    foreach (var nextHop in candidates)
                    {
                        var relayResult = await httpClient.SendSignedAsync(
                            nextHop,
                            HttpMethod.Post,
                            "/v1/s2s/relay",
                            outerJson,
                            $"relay:{relayId:N}",
                            ct);

                        if (relayResult.IsSuccess)
                        {
                            var receiptVerified = TryVerifyReceiptFromResponse(relayResult.ResponseBody, relayId, normDest, destPeer.EffectivePublicKeyBase64, opts.ClockSkewSeconds);
                            if (receiptVerified)
                            {
                                routingTable.RecordRouteSuccess(normDest, nextHop);
                            }
                            else
                            {
                                // 202 queued or unreceipted hop acceptance: monitor for signed end-to-end receipt (black-hole breaker).
                                routingTable.RecordRelayAccepted(normDest, nextHop, relayId);
                            }

                            _logger.LogInformation(
                                "Outbox item {OutboxId} for {Dest} handed off via destination-encrypted relay {NextHop} (relayId={RelayId}, receiptVerified={Verified}).",
                                item.Id, normDest, nextHop, relayId, receiptVerified);

                            return (StatusDelivered, null, attempts, item.NextAttemptAt, DateTimeOffset.UtcNow, nextHop, relayId);
                        }

                        // SEC-90 Option B: relay reached destination, which returned exact 403 GROUP_NOT_SYNCED.
                        // Do not penalize the healthy relay hop; retry with backoff and trigger deduped re-sync.
                        if (GroupNotSyncedRetryPolicy.IsExactGroupNotSynced(relayResult.StatusCode, relayResult.ResponseBody))
                        {
                            return await HandleGroupNotSyncedAsync(
                                db, httpClient, routingTable, signer, peerRegistry, circuitBreaker,
                                item, opts, attempts, now, nextHop, relayId, ct);
                        }

                        // GAP 2: relay reached destination and received HTTP 409; retry once without penalizing the healthy hop.
                        if (relayResult.StatusCode == 409)
                        {
                            var err409 = Truncate(relayResult.ErrorMessage ?? "HTTP 409", 1024);
                            if (attempts <= 1 && item.ExpiresAt > now && attempts < Math.Max(1, opts.OutboxMaxAttempts))
                            {
                                var backoff409 = GroupNotSyncedRetryPolicy.ComputeBackoff(attempts);
                                return (StatusPending, err409, attempts, now.Add(backoff409), null, nextHop, relayId);
                            }
                            return (StatusDeadLetter, err409, attempts, item.NextAttemptAt, _utcNow(), nextHop, relayId);
                        }

                        var hopErr = relayResult.ErrorMessage ?? $"HTTP {relayResult.StatusCode}";
                        routingTable.RecordRouteFailure(normDest, nextHop, hopErr);
                        _logger.LogWarning("Relay failover hop {NextHop} for {Dest} failed: {Error}. Trying next disjoint candidate.", nextHop, normDest, hopErr);
                    }
                }
            }
        }

        var finishNow = _utcNow();
        var failureMessage = directResult is not null
            ? Truncate(directResult.ErrorMessage ?? $"HTTP {directResult.StatusCode}", 1024)
            : $"Circuit breaker is open for peer '{item.TargetServerDomain}' and no healthy relay path succeeded.";

        if (attempts >= Math.Max(1, opts.OutboxMaxAttempts))
        {
            return (StatusDeadLetter, failureMessage, attempts, item.NextAttemptAt, finishNow, item.NextHopDomain, item.RelayId);
        }

        var backoff = GroupNotSyncedRetryPolicy.ComputeBackoff(attempts);
        return (StatusPending, failureMessage, attempts, finishNow.Add(backoff), null, item.NextHopDomain, item.RelayId);
    }

    private async Task<(string Status, string? LastError, int Attempts, DateTimeOffset NextAttemptAt, DateTimeOffset? CompletedAt, string? NextHop, Guid? RelayId)>
        HandleGroupNotSyncedAsync(
            AppDbContext db,
            IFederationHttpClient httpClient,
            IMeshRoutingTable? routingTable,
            IFederationSigner? signer,
            IFederationPeerRegistry? peerRegistry,
            IPeerCircuitBreaker? circuitBreaker,
            FederatedOutboxItem item,
            FederationOptions opts,
            int attempts,
            DateTimeOffset now,
            string? nextHop,
            Guid? relayId,
            CancellationToken ct)
    {
        if (item.ExpiresAt <= now)
            return (StatusDeadLetter, "Outbox item expired before delivery.", attempts, item.NextAttemptAt, now, nextHop, relayId);

        if (attempts >= Math.Max(1, opts.OutboxMaxAttempts))
            return (StatusDeadLetter, GroupNotSyncedRetryPolicy.ErrorCode, attempts, item.NextAttemptAt, now, nextHop, relayId);

        var backoff = GroupNotSyncedRetryPolicy.ComputeBackoff(attempts);
        var nextAttemptAt = now.Add(backoff);
        await TryResyncGroupAsync(db, httpClient, routingTable, signer, peerRegistry, circuitBreaker, item.TargetServerDomain, item.EndpointPath, opts, backoff, now, ct);
        return (StatusPending, GroupNotSyncedRetryPolicy.ErrorCode, attempts, nextAttemptAt, null, nextHop, relayId);
    }

    private bool TryReserveResyncWindow(string normalizedPeer, Guid groupId, DateTimeOffset now, TimeSpan window)
    {
        var key = (normalizedPeer, groupId);
        while (true)
        {
            if (_resyncWindowEndsAt.TryGetValue(key, out var existingEnd))
            {
                if (now < existingEnd)
                    return false;

                if (_resyncWindowEndsAt.TryUpdate(key, now.Add(window), existingEnd))
                    return true;
            }
            else if (_resyncWindowEndsAt.TryAdd(key, now.Add(window)))
            {
                return true;
            }
        }
    }

    private async Task TryResyncGroupAsync(
        AppDbContext db,
        IFederationHttpClient httpClient,
        IMeshRoutingTable? routingTable,
        IFederationSigner? signer,
        IFederationPeerRegistry? peerRegistry,
        IPeerCircuitBreaker? circuitBreaker,
        string targetServerDomain,
        string endpointPath,
        FederationOptions opts,
        TimeSpan backoffWindow,
        DateTimeOffset now,
        CancellationToken ct)
    {
        try
        {
            if (!GroupNotSyncedRetryPolicy.TryExtractGroupIdFromMessagesPath(endpointPath, out var groupId))
                return;

            if (!FederationDomain.TryNormalize(opts.ServerDomain, out var ownDomain) ||
                !FederationDomain.TryNormalize(targetServerDomain, out var normPeer))
                return;

            if (!TryReserveResyncWindow(normPeer, groupId, now, backoffWindow))
            {
                _logger.LogDebug("Skipping duplicate GROUP_NOT_SYNCED re-sync for {GroupId} -> {Peer} (within backoff window).", groupId, normPeer);
                return;
            }

            var routes = await db.FederatedGroupRoutes
                .AsNoTracking()
                .Where(r => r.GroupId == groupId)
                .ToListAsync(ct);

            // Round 1 SEC-72: only the group's home server may push signed group sync to remote peers.
            if (routes.Count == 0 || !routes.All(r =>
                    FederationDomain.TryNormalize(r.HomeServerDomain, out var rh) &&
                    string.Equals(rh, ownDomain, StringComparison.Ordinal)))
            {
                _logger.LogDebug("Skipping GROUP_NOT_SYNCED re-sync for {GroupId} -> {Peer}: local server {Own} is not the group home server.", groupId, normPeer, ownDomain);
                return;
            }

            var ops = await db.GroupMembershipOps
                .AsNoTracking()
                .Where(o => o.GroupId == groupId)
                .OrderBy(o => o.Epoch)
                .Take(FederatedGroupSyncVerifier.MaxGroupOpsPerGroup + 1)
                .ToListAsync(ct);
            if (ops.Count > FederatedGroupSyncVerifier.MaxGroupOpsPerGroup)
            {
                _logger.LogWarning("Skipping GROUP_NOT_SYNCED re-sync for {GroupId} -> {Peer}: group ops exceed cap {Cap}.", groupId, normPeer, FederatedGroupSyncVerifier.MaxGroupOpsPerGroup);
                return;
            }

            var memberDtos = routes
                .Select(r => new FederatedGroupMemberRouteDto(r.RemoteUserId, r.RemoteServerDomain, r.Role, r.LeftAt == null))
                .ToList();

            var opDtos = ops
                .Select(o => new FederatedGroupOpDto(
                    o.Epoch,
                    Convert.ToBase64String(o.Body),
                    Convert.ToBase64String(o.Signature),
                    o.SignerUserId,
                    o.SignerDeviceId,
                    o.CreatedAt))
                .ToList();

            var homeGroupHash = await db.ChatGroups
                .AsNoTracking()
                .Where(g => g.Id == groupId)
                .Select(g => g.DeliveryAccessKeyHash)
                .FirstOrDefaultAsync(ct);
            var homeGroupHashB64 = homeGroupHash is { Length: 32 } ? Convert.ToBase64String(homeGroupHash) : string.Empty;

            var syncPath = $"/v1/s2s/groups/{groupId}/sync";
            var chunks = opDtos.Count == 0
                ? new List<IReadOnlyList<FederatedGroupOpDto>> { Array.Empty<FederatedGroupOpDto>() }
                : opDtos.Chunk(FederationInboundCaps.MaxSyncOps).Select(c => (IReadOnlyList<FederatedGroupOpDto>)c).ToList();

            for (var chunkIdx = 0; chunkIdx < chunks.Count; chunkIdx++)
            {
                var syncPayload = JsonSerializer.Serialize(
                    new S2SGroupSyncRequest(groupId, ownDomain, null, memberDtos, chunks[chunkIdx], chunkIdx == chunks.Count - 1 ? homeGroupHashB64 : null),
                    JsonOptions);
                var idempKey = $"grp-resync:{groupId:N}:{chunkIdx}:{now.ToUnixTimeMilliseconds()}";

                S2SHttpResult? res = null;
                if (circuitBreaker?.IsOpen(normPeer) != true)
                {
                    res = await httpClient.SendSignedAsync(normPeer, HttpMethod.Post, syncPath, syncPayload, idempKey, ct);
                    if (res.IsSuccess)
                        continue;
                }

                // Fallback to destination-encrypted relay if direct sync failed or direct breaker is open.
                var relayed = false;
                if (opts.Relay.Enabled && routingTable is not null && signer is not null && signer.IsConfigured && peerRegistry is not null)
                {
                    var destPeer = peerRegistry.GetEnabledPeer(normPeer);
                    if (destPeer is not null && !string.IsNullOrWhiteSpace(destPeer.RelayEncryptionPublicKey))
                    {
                        var candidates = routingTable.SelectRelayCandidates(normPeer, maxCandidates: opts.Relay.EffectiveMaxDisjointFailoverPaths);
                        foreach (var nextHop in candidates)
                        {
                            var relayId = Guid.NewGuid();
                            var outer = RelayEnvelopeCrypto.Seal(
                                originSigner: signer,
                                originDomain: ownDomain,
                                destinationDomain: normPeer,
                                destinationRelayEncryptionPublicKeyBase64: destPeer.RelayEncryptionPublicKey,
                                targetPath: syncPath,
                                payloadJson: syncPayload,
                                maxHops: opts.Relay.EffectiveMaxHops,
                                ttl: TimeSpan.FromSeconds(opts.Relay.EffectiveEnvelopeTtlSeconds),
                                relayId: relayId,
                                now: now);
                            var relayRes = await httpClient.SendSignedAsync(
                                nextHop, HttpMethod.Post, "/v1/s2s/relay",
                                JsonSerializer.Serialize(outer, JsonOptions), $"relay:{relayId:N}", ct);
                            if (relayRes.IsSuccess)
                            {
                                relayed = true;
                                break;
                            }
                        }
                    }
                }

                if (!relayed)
                {
                    _logger.LogWarning("GROUP_NOT_SYNCED re-sync chunk {Chunk} for {GroupId} -> {Peer} failed (HTTP {Status}).", chunkIdx, groupId, normPeer, res?.StatusCode ?? 0);
                    break;
                }
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "GROUP_NOT_SYNCED re-sync failed for {Peer} {Path}.", targetServerDomain, endpointPath);
        }
    }

    private async Task<(string Status, string? LastError, int Attempts, DateTimeOffset NextAttemptAt, DateTimeOffset? CompletedAt, string? NextHop)>
        ProcessTransitRelayItemAsync(
            IFederationHttpClient httpClient,
            IMeshRoutingTable? routingTable,
            IFederationPeerRegistry? peerRegistry,
            IPeerCircuitBreaker? circuitBreaker,
            FederatedOutboxItem item,
            FederationOptions opts,
            DateTimeOffset now,
            CancellationToken ct)
    {
        var attempts = item.AttemptCount + 1;

        RelayOuterEnvelope? envelope;
        try
        {
            envelope = JsonSerializer.Deserialize<RelayOuterEnvelope>(item.PayloadJson, JsonOptions);
        }
        catch (JsonException)
        {
            return (StatusDeadLetter, "Malformed queued relay envelope JSON.", attempts, item.NextAttemptAt, now, item.NextHopDomain);
        }

        if (envelope is null || !FederationDomain.TryNormalize(item.FinalDestinationDomain ?? envelope.DestinationDomain, out var finalDest))
            return (StatusDeadLetter, "Invalid FinalDestinationDomain on queued relay envelope.", attempts, item.NextAttemptAt, now, item.NextHopDomain);

        var tried = new HashSet<string>(envelope.VisitedDomains, StringComparer.Ordinal);
        if (FederationDomain.TryNormalize(opts.ServerDomain, out var localDomain))
            tried.Add(localDomain);

        // Try the originally selected next hop first, then dynamically reroute mid-flight if it fails!
        var attemptOrder = new List<string>();
        if (FederationDomain.TryNormalize(item.TargetServerDomain, out var initialNextHop) &&
            (circuitBreaker is null || !circuitBreaker.IsOpen(initialNextHop)))
        {
            attemptOrder.Add(initialNextHop);
        }

        // If the final destination itself is directly reachable (and hasn't been tried), prefer direct final delivery on reroute.
        var triedSet = new HashSet<string>(tried, StringComparer.Ordinal);
        if (initialNextHop is not null) triedSet.Add(initialNextHop);

        if (peerRegistry?.GetEnabledPeer(finalDest) is not null &&
            !envelope.VisitedDomains.Contains(finalDest, StringComparer.Ordinal) &&
            !string.Equals(initialNextHop, finalDest, StringComparison.Ordinal) &&
            (circuitBreaker is null || !circuitBreaker.IsOpen(finalDest)))
        {
            attemptOrder.Add(finalDest);
        }

        if (routingTable is not null)
        {
            var alternates = routingTable.SelectRelayCandidates(
                finalDest,
                excludeDomains: triedSet,
                maxCandidates: opts.Relay.EffectiveMaxDisjointFailoverPaths);
            foreach (var alt in alternates)
            {
                if (!attemptOrder.Contains(alt, StringComparer.Ordinal))
                    attemptOrder.Add(alt);
            }
        }

        string? lastError = null;
        foreach (var nextHop in attemptOrder)
        {
            var res = await httpClient.SendSignedAsync(
                nextHop,
                HttpMethod.Post,
                "/v1/s2s/relay",
                item.PayloadJson,
                $"relay:{envelope.RelayId:N}:{nextHop}",
                ct);

            if (res.IsSuccess)
            {
                routingTable?.RecordRouteSuccess(finalDest, nextHop);
                return (StatusDelivered, null, attempts, item.NextAttemptAt, DateTimeOffset.UtcNow, nextHop);
            }

            // SEC-90 Option B: destination rejected relayed group message with exact 403 GROUP_NOT_SYNCED.
            // Do not penalize the healthy hop; intermediate relays cannot inspect encrypted payloads to push sync,
            // so retry with exponential backoff up to ExpiresAt / OutboxMaxAttempts.
            if (GroupNotSyncedRetryPolicy.IsExactGroupNotSynced(res.StatusCode, res.ResponseBody))
            {
                if (item.ExpiresAt <= now)
                    return (StatusDeadLetter, "Outbox item expired before delivery.", attempts, item.NextAttemptAt, now, item.NextHopDomain);
                if (attempts >= Math.Max(1, opts.OutboxMaxAttempts))
                    return (StatusDeadLetter, GroupNotSyncedRetryPolicy.ErrorCode, attempts, item.NextAttemptAt, now, item.NextHopDomain);
                var gnsBackoff = GroupNotSyncedRetryPolicy.ComputeBackoff(attempts);
                return (StatusPending, GroupNotSyncedRetryPolicy.ErrorCode, attempts, now.Add(gnsBackoff), null, item.NextHopDomain);
            }

            // GAP 2: HTTP 409 from destination over transit relay is retryable once without penalizing the healthy hop.
            if (res.StatusCode == 409)
            {
                var err409 = Truncate(res.ErrorMessage ?? "HTTP 409", 1024);
                if (attempts <= 1 && item.ExpiresAt > now && attempts < Math.Max(1, opts.OutboxMaxAttempts))
                {
                    var backoff409 = GroupNotSyncedRetryPolicy.ComputeBackoff(attempts);
                    return (StatusPending, err409, attempts, now.Add(backoff409), null, item.NextHopDomain);
                }
                return (StatusDeadLetter, err409, attempts, item.NextAttemptAt, _utcNow(), item.NextHopDomain);
            }

            lastError = Truncate(res.ErrorMessage ?? $"HTTP {res.StatusCode}", 1024);
            routingTable?.RecordRouteFailure(finalDest, nextHop, lastError);
            _logger.LogWarning(
                "Transit relay {RelayId} toward {Dest} failed via {NextHop}: {Error}. Attempting mid-flight reroute.",
                envelope.RelayId, finalDest, nextHop, lastError);
        }

        lastError ??= $"No healthy next hop available to reroute relay {envelope.RelayId} toward {finalDest}.";
        var finishNow = _utcNow();
        if (attempts >= Math.Max(1, opts.OutboxMaxAttempts))
            return (StatusDeadLetter, lastError, attempts, item.NextAttemptAt, finishNow, item.NextHopDomain);

        var backoff = GroupNotSyncedRetryPolicy.ComputeBackoff(attempts);
        return (StatusPending, lastError, attempts, finishNow.Add(backoff), null, item.NextHopDomain);
    }

    private static bool TryVerifyReceiptFromResponse(
        string responseBody,
        Guid expectedRelayId,
        string expectedDestinationDomain,
        string destinationSigningPublicKeyBase64,
        int clockSkewSeconds)
    {
        if (string.IsNullOrWhiteSpace(responseBody) || string.IsNullOrWhiteSpace(destinationSigningPublicKeyBase64))
            return false;

        try
        {
            var resp = JsonSerializer.Deserialize<S2SRelayResponse>(responseBody, JsonOptions);
            if (resp?.Receipt is null) return false;
            if (resp.Receipt.RelayId != expectedRelayId) return false;
            if (!FederationDomain.TryNormalize(resp.Receipt.DestinationDomain, out var normDest) ||
                !string.Equals(normDest, expectedDestinationDomain, StringComparison.Ordinal))
                return false;

            return RelayEnvelopeCrypto.VerifyReceipt(resp.Receipt, destinationSigningPublicKeyBase64, clockSkewSeconds);
        }
        catch (JsonException)
        {
            return false;
        }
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
    /// Deletes delivered / dead-letter rows older than <c>OutboxRetentionDays</c> AND expired
    /// <c>relay_seen_entries</c> rows in bounded SQL batches (no entity hydration).
    /// </summary>
    public async Task<int> PurgeCompletedAsync(CancellationToken ct = default)
    {
        var opts = _options.CurrentValue;
        var batchSize = opts.EffectiveOutboxPurgeBatchSize;
        var cutoff = DateTimeOffset.UtcNow.AddDays(-opts.EffectiveOutboxRetentionDays);
        var now = DateTimeOffset.UtcNow;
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

        var seenDeleted = 0;
        while (true)
        {
            ct.ThrowIfCancellationRequested();
            var deleted = await db.RelaySeenEntries
                .Where(r => r.ExpiresAtUtc < now)
                .OrderBy(r => r.RelayId)
                .Take(batchSize)
                .ExecuteDeleteAsync(ct);
            seenDeleted += deleted;
            if (deleted < batchSize) break;
        }

        if (totalDeleted > 0 || seenDeleted > 0)
            _logger.LogInformation("Purged {OutboxCount} completed federated outbox rows and {SeenCount} expired relay seen entries", totalDeleted, seenDeleted);

        return totalDeleted;
    }

    private static string Truncate(string value, int max) => value.Length <= max ? value : value[..max];
}
