using System.Text.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Options;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using StackExchange.Redis;

namespace GdotChat.Infrastructure.Federation;

/// <summary>
/// PERF-12: Redis-synchronized <see cref="IMeshRoutingTable"/> with a short local read-through cache.
/// Delegates all path-vector validation, Ed25519 verification, loop prevention, static overrides,
/// node-disjoint failover, and receipt tracking to <see cref="MeshRoutingTable"/> while storing
/// learned routes per announcer in Redis (<c>gdot:fed:mesh:routes</c>) so all API replicas converge
/// within <c>refreshInterval</c> (default 2s) and hot-path lookups stay purely in RAM.
/// </summary>
public sealed class RedisMeshRoutingTable : IMeshRoutingTable
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);
    public static readonly TimeSpan DefaultRefreshInterval = TimeSpan.FromSeconds(2);

    private readonly IConnectionMultiplexer _multiplexer;
    private readonly IOptionsMonitor<FederationOptions> _options;
    private readonly Func<DateTimeOffset> _clock;
    private readonly TimeSpan _refreshInterval;
    private readonly RedisKey _routesHashKey;
    private readonly RedisKey _routeCircuitsHashKey;
    private readonly string _routeFailKeyPrefix;
    private readonly MeshRoutingTable _inner;
    private readonly ILogger<RedisMeshRoutingTable> _logger;
    private readonly object _syncLock = new();
    private DateTimeOffset _lastRefreshUtc = DateTimeOffset.MinValue;
    private long _lastWarningUnixMs;

    private sealed record SharedRouteCircuitPayload(long OpenedUntilMs, string? LastError);

    public RedisMeshRoutingTable(
        IConnectionMultiplexer multiplexer,
        IOptionsMonitor<FederationOptions> options,
        IFederationPeerRegistry peerRegistry,
        IPeerCircuitBreaker peerCircuitBreaker,
        Func<DateTimeOffset>? clock = null,
        TimeSpan? refreshInterval = null,
        string? keyPrefix = null,
        ILogger<RedisMeshRoutingTable>? logger = null)
    {
        _multiplexer = multiplexer;
        _options = options;
        _clock = clock ?? (() => DateTimeOffset.UtcNow);
        _refreshInterval = refreshInterval is { } r && r > TimeSpan.Zero ? r : DefaultRefreshInterval;
        var prefix = RedisFederationKeyHelper.NormalizePrefix(keyPrefix);
        _routesHashKey = (RedisKey)$"{prefix}mesh:routes";
        _routeCircuitsHashKey = (RedisKey)$"{prefix}mesh:route-circuits";
        _routeFailKeyPrefix = $"{prefix}mesh:route-fail:";
        _inner = new MeshRoutingTable(options, peerRegistry, peerCircuitBreaker, _clock);
        _logger = logger ?? NullLogger<RedisMeshRoutingTable>.Instance;
    }

    public MergeAnnouncementResult MergeAnnouncement(
        S2SRouteAnnouncementRequest announcement,
        string authenticatedSenderDomain,
        DateTimeOffset? now = null)
    {
        var ts = now ?? _clock();
        var result = _inner.MergeAnnouncement(announcement, authenticatedSenderDomain, ts);
        if (!result.Accepted)
            return result;

        var senderDomain = RedisFederationKeyHelper.NormalizeDomain(authenticatedSenderDomain);
        var senderRoutes = _inner.ExportDynamicRoutesBySender(senderDomain, ts);

        try
        {
            var db = _multiplexer.GetDatabase();
            if (senderRoutes.Count == 0)
            {
                db.HashDelete(_routesHashKey, senderDomain);
            }
            else
            {
                var json = JsonSerializer.Serialize(senderRoutes, JsonOptions);
                db.HashSet(_routesHashKey, senderDomain, json);
            }
        }
        catch (Exception ex) when (ex is RedisException or TimeoutException)
        {
            RedisFederationKeyHelper.LogThrottledWarning(
                _logger,
                ref _lastWarningUnixMs,
                ts,
                ex,
                nameof(RedisMeshRoutingTable),
                "keeping route announcement local only");
        }

        return result;
    }

    public S2SRouteAnnouncementRequest BuildSignedAnnouncement(
        IFederationSigner signer,
        DateTimeOffset? now = null)
    {
        var ts = now ?? _clock();
        RefreshIfStale(ts);
        return _inner.BuildSignedAnnouncement(signer, ts);
    }

    public IReadOnlyList<string> SelectRelayCandidates(
        string destinationDomain,
        IReadOnlyCollection<string>? excludeDomains = null,
        int? maxCandidates = null,
        DateTimeOffset? now = null)
    {
        var ts = now ?? _clock();
        RefreshIfStale(ts);
        var candidates = _inner.SelectRelayCandidates(destinationDomain, excludeDomains, maxCandidates, ts);
        if (candidates.Count == 0 || !FederationDomain.TryNormalize(destinationDomain, out var normDest))
            return candidates;

        // Exclude any candidate whose shared route circuit is currently open in Redis (e.g., tripped on another replica).
        var openHops = GetSharedOpenRouteHops(normDest, candidates, ts);
        if (openHops.Count == 0)
            return candidates;

        var expandedExclusions = new HashSet<string>(openHops, StringComparer.Ordinal);
        if (excludeDomains is not null)
        {
            foreach (var d in excludeDomains)
                expandedExclusions.Add(d);
        }
        return _inner.SelectRelayCandidates(destinationDomain, expandedExclusions, maxCandidates, ts);
    }

    public void RecordRelayAccepted(string destinationDomain, string nextHopDomain, Guid relayId, DateTimeOffset? now = null) =>
        _inner.RecordRelayAccepted(destinationDomain, nextHopDomain, relayId, now);

    public bool RecordRelayReceipt(Guid relayId, string destinationDomain, DateTimeOffset? now = null) =>
        _inner.RecordRelayReceipt(relayId, destinationDomain, now);

    public int SweepExpiredReceipts(DateTimeOffset? now = null)
    {
        var ts = now ?? _clock();
        var tripped = _inner.SweepExpiredReceipts(ts);
        if (tripped > 0)
        {
            var opened = _inner.ExportOpenedRouteCircuits(ts);
            if (opened.Count > 0)
            {
                try
                {
                    var db = _multiplexer.GetDatabase();
                    foreach (var (dest, hop, until, error) in opened)
                    {
                        var field = RouteCircuitField(dest, hop);
                        var payload = JsonSerializer.Serialize(
                            new SharedRouteCircuitPayload(until.ToUnixTimeMilliseconds(), RedisFederationKeyHelper.TruncateError(error)),
                            JsonOptions);
                        db.HashSet(_routeCircuitsHashKey, field, payload);
                    }
                }
                catch (Exception ex) when (ex is RedisException or TimeoutException)
                {
                    RedisFederationKeyHelper.LogThrottledWarning(
                        _logger,
                        ref _lastWarningUnixMs,
                        ts,
                        ex,
                        nameof(RedisMeshRoutingTable),
                        "keeping black-hole route circuit open local only");
                }
            }
        }
        return tripped;
    }

    public void RecordRouteFailure(string destinationDomain, string nextHopDomain, string? error = null, DateTimeOffset? now = null)
    {
        var ts = now ?? _clock();
        _inner.RecordRouteFailure(destinationDomain, nextHopDomain, error, ts);

        if (!FederationDomain.TryNormalize(destinationDomain, out var normDest) ||
            !FederationDomain.TryNormalize(nextHopDomain, out var normHop))
            return;

        var opts = _options.CurrentValue;
        var threshold = Math.Max(1, opts.CircuitBreakerFailureThreshold);
        var openDuration = TimeSpan.FromSeconds(opts.Relay.EffectiveRouteCircuitOpenSeconds);
        var failKey = RouteFailKey(normDest, normHop);
        var ttlMs = Math.Max((long)(openDuration.TotalMilliseconds * 10), (long)TimeSpan.FromHours(1).TotalMilliseconds);

        try
        {
            var db = _multiplexer.GetDatabase();
            var failures = (long)db.ScriptEvaluate(
                RedisPeerRateLimiter.IncrementWithTtlLua,
                [failKey],
                [ttlMs]);
            if (failures >= threshold)
            {
                var openUntilMs = ts.Add(openDuration).ToUnixTimeMilliseconds();
                var payload = JsonSerializer.Serialize(
                    new SharedRouteCircuitPayload(openUntilMs, RedisFederationKeyHelper.TruncateError(error)),
                    JsonOptions);
                db.HashSet(_routeCircuitsHashKey, RouteCircuitField(normDest, normHop), payload);
            }
        }
        catch (Exception ex) when (ex is RedisException or TimeoutException)
        {
            RedisFederationKeyHelper.LogThrottledWarning(
                _logger,
                ref _lastWarningUnixMs,
                ts,
                ex,
                nameof(RedisMeshRoutingTable),
                "keeping route failure local only");
        }
    }

    public void RecordRouteSuccess(string destinationDomain, string nextHopDomain, DateTimeOffset? now = null)
    {
        var ts = now ?? _clock();
        _inner.RecordRouteSuccess(destinationDomain, nextHopDomain, ts);

        if (!FederationDomain.TryNormalize(destinationDomain, out var normDest) ||
            !FederationDomain.TryNormalize(nextHopDomain, out var normHop))
            return;

        var localSnap = _inner.GetHealthSnapshot(normDest, normHop, ts);
        try
        {
            var db = _multiplexer.GetDatabase();
            db.KeyDelete(RouteFailKey(normDest, normHop));
            if (localSnap.ConsecutiveMissingReceipts == 0)
                db.HashDelete(_routeCircuitsHashKey, RouteCircuitField(normDest, normHop));
        }
        catch (Exception ex) when (ex is RedisException or TimeoutException)
        {
            RedisFederationKeyHelper.LogThrottledWarning(
                _logger,
                ref _lastWarningUnixMs,
                ts,
                ex,
                nameof(RedisMeshRoutingTable),
                "keeping route recovery local only");
        }
    }

    public bool IsRouteCircuitOpen(string destinationDomain, string nextHopDomain, DateTimeOffset? now = null)
    {
        var ts = now ?? _clock();
        if (_inner.IsRouteCircuitOpen(destinationDomain, nextHopDomain, ts))
            return true;

        if (!FederationDomain.TryNormalize(destinationDomain, out var normDest) ||
            !FederationDomain.TryNormalize(nextHopDomain, out var normHop))
            return false;

        try
        {
            var db = _multiplexer.GetDatabase();
            return IsSharedRouteCircuitOpen(db, normDest, normHop, ts);
        }
        catch (Exception ex) when (ex is RedisException or TimeoutException)
        {
            RedisFederationKeyHelper.LogThrottledWarning(
                _logger,
                ref _lastWarningUnixMs,
                ts,
                ex,
                nameof(RedisMeshRoutingTable),
                "falling back to local route circuit state");
            return false;
        }
    }

    public MeshRouteHealthSnapshot GetHealthSnapshot(string destinationDomain, string nextHopDomain, DateTimeOffset? now = null)
    {
        var ts = now ?? _clock();
        var local = _inner.GetHealthSnapshot(destinationDomain, nextHopDomain, ts);
        if (local.IsCircuitOpen)
            return local;

        try
        {
            var db = _multiplexer.GetDatabase();
            var raw = db.HashGet(_routeCircuitsHashKey, RouteCircuitField(local.DestinationDomain, local.NextHopDomain));
            if (raw.HasValue)
            {
                var payload = JsonSerializer.Deserialize<SharedRouteCircuitPayload>(raw.ToString(), JsonOptions);
                if (payload is not null)
                {
                    var until = DateTimeOffset.FromUnixTimeMilliseconds(payload.OpenedUntilMs);
                    if (until > ts)
                    {
                        return local with
                        {
                            IsCircuitOpen = true,
                            CircuitOpenedUntilUtc = until,
                            LastError = payload.LastError ?? local.LastError,
                        };
                    }
                    db.HashDelete(_routeCircuitsHashKey, RouteCircuitField(local.DestinationDomain, local.NextHopDomain));
                }
            }
        }
        catch (Exception ex) when (ex is RedisException or TimeoutException)
        {
            RedisFederationKeyHelper.LogThrottledWarning(
                _logger,
                ref _lastWarningUnixMs,
                ts,
                ex,
                nameof(RedisMeshRoutingTable),
                "returning local route health snapshot");
        }

        return local;
    }

    public IReadOnlyList<MeshRouteEntry> GetRoutesSnapshot(string? destinationDomain = null, DateTimeOffset? now = null)
    {
        var ts = now ?? _clock();
        RefreshIfStale(ts);
        return _inner.GetRoutesSnapshot(destinationDomain, ts);
    }

    /// <summary>Forces an immediate refresh from Redis (useful for diagnostics and deterministic tests).</summary>
    public void ForceRefresh(DateTimeOffset? now = null)
    {
        var ts = now ?? _clock();
        lock (_syncLock)
        {
            RefreshCoreLocked(ts);
        }
    }

    private void RefreshIfStale(DateTimeOffset now)
    {
        if (now - _lastRefreshUtc < _refreshInterval)
            return;

        lock (_syncLock)
        {
            if (now - _lastRefreshUtc < _refreshInterval)
                return;
            RefreshCoreLocked(now);
        }
    }

    private void RefreshCoreLocked(DateTimeOffset now)
    {
        _lastRefreshUtc = now;
        try
        {
            var db = _multiplexer.GetDatabase();
            var entries = db.HashGetAll(_routesHashKey);
            var rebuilt = new List<MeshRouteEntry>();

            foreach (var entry in entries)
            {
                if (!entry.Value.HasValue)
                    continue;

                List<MeshRouteEntry>? parsed;
                try
                {
                    parsed = JsonSerializer.Deserialize<List<MeshRouteEntry>>(entry.Value.ToString(), JsonOptions);
                }
                catch (JsonException)
                {
                    db.HashDelete(_routesHashKey, entry.Name);
                    continue;
                }

                if (parsed is null || parsed.Count == 0)
                {
                    db.HashDelete(_routesHashKey, entry.Name);
                    continue;
                }

                var alive = parsed.Where(r => r is not null && r.ExpiresAtUtc > now).ToList();
                if (alive.Count == 0)
                {
                    db.HashDelete(_routesHashKey, entry.Name);
                    continue;
                }

                rebuilt.AddRange(alive);
            }

            _inner.ReplaceDynamicRoutesForSync(rebuilt, now);
        }
        catch (Exception ex) when (ex is RedisException or TimeoutException)
        {
            RedisFederationKeyHelper.LogThrottledWarning(
                _logger,
                ref _lastWarningUnixMs,
                now,
                ex,
                nameof(RedisMeshRoutingTable),
                "serving cached local mesh routes");
        }
    }

    private HashSet<string> GetSharedOpenRouteHops(string normDest, IReadOnlyList<string> candidates, DateTimeOffset now)
    {
        var openHops = new HashSet<string>(StringComparer.Ordinal);
        try
        {
            var db = _multiplexer.GetDatabase();
            foreach (var hop in candidates)
            {
                if (IsSharedRouteCircuitOpen(db, normDest, hop, now))
                    openHops.Add(hop);
            }
        }
        catch (Exception ex) when (ex is RedisException or TimeoutException)
        {
            RedisFederationKeyHelper.LogThrottledWarning(
                _logger,
                ref _lastWarningUnixMs,
                now,
                ex,
                nameof(RedisMeshRoutingTable),
                "skipping remote route circuit check during candidate selection");
        }
        return openHops;
    }

    private bool IsSharedRouteCircuitOpen(IDatabase db, string normDest, string normHop, DateTimeOffset now)
    {
        var field = RouteCircuitField(normDest, normHop);
        var raw = db.HashGet(_routeCircuitsHashKey, field);
        if (!raw.HasValue)
            return false;

        SharedRouteCircuitPayload? payload;
        try
        {
            payload = JsonSerializer.Deserialize<SharedRouteCircuitPayload>(raw.ToString(), JsonOptions);
        }
        catch (JsonException)
        {
            db.HashDelete(_routeCircuitsHashKey, field);
            return false;
        }

        if (payload is null)
            return false;

        if (now.ToUnixTimeMilliseconds() >= payload.OpenedUntilMs)
        {
            db.HashDelete(_routeCircuitsHashKey, field);
            return false;
        }

        return true;
    }

    private static RedisValue RouteCircuitField(string normDest, string normHop) => $"{normDest}\0{normHop}";

    private RedisKey RouteFailKey(string normDest, string normHop) =>
        (RedisKey)$"{_routeFailKeyPrefix}{RedisFederationKeyHelper.HashHex($"{normDest}\0{normHop}")}";
}
