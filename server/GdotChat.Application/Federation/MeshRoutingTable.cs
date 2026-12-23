using System.Collections.Concurrent;
using GdotChat.Application.DTOs;
using GdotChat.Application.Options;
using Microsoft.Extensions.Options;

namespace GdotChat.Application.Federation;

public sealed record MeshRouteEntry(
    string DestinationDomain,
    string NextHopDomain,
    int HopCount,
    IReadOnlyList<string> PathDomains,
    string SourceAnnouncerDomain,
    DateTimeOffset AdvertisedAtUtc,
    DateTimeOffset ExpiresAtUtc,
    bool IsStatic = false);

public sealed record MeshRouteHealthSnapshot(
    string DestinationDomain,
    string NextHopDomain,
    bool IsCircuitOpen,
    int ConsecutiveFailures,
    int ConsecutiveMissingReceipts,
    int PendingReceiptCount,
    DateTimeOffset? CircuitOpenedUntilUtc,
    DateTimeOffset? LastSuccessAtUtc,
    string? LastError);

public sealed record MergeAnnouncementResult(
    bool Accepted,
    int AcceptedRoutes,
    int RejectedRoutes,
    string? ErrorCode = null,
    string? ErrorMessage = null);

public interface IMeshRateLimiters
{
    IPeerRateLimiter Relay { get; }
    IPeerRateLimiter Routes { get; }
}

public interface IMeshRoutingTable
{
    MergeAnnouncementResult MergeAnnouncement(
        S2SRouteAnnouncementRequest announcement,
        string authenticatedSenderDomain,
        DateTimeOffset? now = null);

    S2SRouteAnnouncementRequest BuildSignedAnnouncement(
        IFederationSigner signer,
        DateTimeOffset? now = null);

    IReadOnlyList<string> SelectRelayCandidates(
        string destinationDomain,
        IReadOnlyCollection<string>? excludeDomains = null,
        int? maxCandidates = null,
        DateTimeOffset? now = null);

    void RecordRelayAccepted(
        string destinationDomain,
        string nextHopDomain,
        Guid relayId,
        DateTimeOffset? now = null);

    bool RecordRelayReceipt(
        Guid relayId,
        string destinationDomain,
        DateTimeOffset? now = null);

    int SweepExpiredReceipts(DateTimeOffset? now = null);

    void RecordRouteFailure(
        string destinationDomain,
        string nextHopDomain,
        string? error = null,
        DateTimeOffset? now = null);

    void RecordRouteSuccess(
        string destinationDomain,
        string nextHopDomain,
        DateTimeOffset? now = null);

    bool IsRouteCircuitOpen(
        string destinationDomain,
        string nextHopDomain,
        DateTimeOffset? now = null);

    MeshRouteHealthSnapshot GetHealthSnapshot(
        string destinationDomain,
        string nextHopDomain,
        DateTimeOffset? now = null);

    IReadOnlyList<MeshRouteEntry> GetRoutesSnapshot(
        string? destinationDomain = null,
        DateTimeOffset? now = null);
}

/// <summary>
/// Dedicated per-peer rate limiters for D-04 relay envelopes and route gossip announcements
/// so mesh transit traffic stays isolated from regular S2S endpoint quotas.
/// </summary>
public sealed class MeshRateLimiters : IMeshRateLimiters
{
    public PeerRateLimiter Relay { get; } = new();
    public PeerRateLimiter Routes { get; } = new();
    IPeerRateLimiter IMeshRateLimiters.Relay => Relay;
    IPeerRateLimiter IMeshRateLimiters.Routes => Routes;
}

/// <summary>
/// D-04 Option A+: thread-safe signed dynamic path-vector routing table with static admin
/// overrides, disjoint dual-path selection, and per-route signed-receipt black-hole detection.
/// </summary>
public sealed class MeshRoutingTable : IMeshRoutingTable
{
    private readonly IOptionsMonitor<FederationOptions> _options;
    private readonly IFederationPeerRegistry _peerRegistry;
    private readonly IPeerCircuitBreaker _peerCircuitBreaker;
    private readonly Func<DateTimeOffset> _clock;
    private readonly object _lock = new();

    // Keyed by (destinationDomain -> list of learned dynamic routes)
    private readonly Dictionary<string, List<MeshRouteEntry>> _dynamicRoutes = new(StringComparer.Ordinal);

    // Keyed by (destinationDomain, nextHopDomain)
    private readonly ConcurrentDictionary<string, RouteHealthState> _health = new(StringComparer.Ordinal);

    // Reverse index for receipt correlation: relayId -> (destinationDomain, nextHopDomain)
    private readonly ConcurrentDictionary<Guid, (string DestinationDomain, string NextHopDomain)> _pendingRelayIndex = new();

    private sealed class RouteHealthState
    {
        public int ConsecutiveFailures;
        public int ConsecutiveMissingReceipts;
        public DateTimeOffset? CircuitOpenedUntil;
        public DateTimeOffset? LastSuccessAt;
        public string? LastError;
        public readonly Dictionary<Guid, DateTimeOffset> PendingReceipts = new();
    }

    public MeshRoutingTable(
        IOptionsMonitor<FederationOptions> options,
        IFederationPeerRegistry peerRegistry,
        IPeerCircuitBreaker peerCircuitBreaker,
        Func<DateTimeOffset>? clock = null)
    {
        _options = options;
        _peerRegistry = peerRegistry;
        _peerCircuitBreaker = peerCircuitBreaker;
        _clock = clock ?? (() => DateTimeOffset.UtcNow);
    }

    private static string HealthKey(string dest, string nextHop) => $"{dest}\0{nextHop}";

    public MergeAnnouncementResult MergeAnnouncement(
        S2SRouteAnnouncementRequest announcement,
        string authenticatedSenderDomain,
        DateTimeOffset? now = null)
    {
        var opts = _options.CurrentValue;
        var ts = now ?? _clock();

        if (!opts.Enabled || !opts.Relay.Enabled)
            return new MergeAnnouncementResult(false, 0, announcement.Routes?.Count ?? 0, "RELAY_DISABLED", "Mesh relay is disabled.");

        if (!FederationDomain.TryNormalize(opts.ServerDomain, out var localDomain))
            return new MergeAnnouncementResult(false, 0, announcement.Routes?.Count ?? 0, "INVALID_LOCAL_DOMAIN", "Local server domain is invalid.");

        if (!FederationDomain.TryNormalize(authenticatedSenderDomain, out var senderDomain))
            return new MergeAnnouncementResult(false, 0, announcement.Routes?.Count ?? 0, "INVALID_SENDER", "Authenticated sender domain is invalid.");

        if (!FederationDomain.TryNormalize(announcement.AnnouncerDomain, out var announcerDomain) ||
            !string.Equals(announcerDomain, senderDomain, StringComparison.Ordinal))
        {
            return new MergeAnnouncementResult(false, 0, announcement.Routes?.Count ?? 0, "ANNOUNCER_MISMATCH", "AnnouncerDomain must match authenticated caller.");
        }

        var peer = _peerRegistry.GetEnabledPeer(senderDomain);
        if (peer is null || !peer.AllowRelayTransit)
            return new MergeAnnouncementResult(false, 0, announcement.Routes?.Count ?? 0, "RELAY_TRANSIT_FORBIDDEN", "Peer is not authorized for relay transit.");

        if (string.IsNullOrWhiteSpace(peer.EffectivePublicKeyBase64) ||
            !RelayEnvelopeCrypto.VerifyRouteAnnouncement(announcement, peer.EffectivePublicKeyBase64, opts.ClockSkewSeconds, ts))
        {
            return new MergeAnnouncementResult(false, 0, announcement.Routes?.Count ?? 0, "INVALID_ROUTE_SIGNATURE", "Route announcement signature or timestamp is invalid.");
        }

        var maxDestinations = opts.Relay.EffectiveMaxRouteAnnouncementDestinations;
        var routes = announcement.Routes ?? Array.Empty<S2SRouteEntryDto>();
        if (routes.Count > maxDestinations)
            return new MergeAnnouncementResult(false, 0, routes.Count, "TOO_MANY_ROUTES", $"Announcement exceeds max destination cap ({maxDestinations}).");

        var maxHops = opts.Relay.EffectiveMaxHops;
        var expiresAt = announcement.ExpiresAtUtc;
        var maxAllowedExpiry = ts.AddSeconds(opts.Relay.EffectiveRouteTtlSeconds + opts.ClockSkewSeconds);
        if (expiresAt > maxAllowedExpiry)
            expiresAt = maxAllowedExpiry;

        var accepted = new List<MeshRouteEntry>();
        var rejected = 0;

        foreach (var entry in routes)
        {
            if (entry is null ||
                !FederationDomain.TryNormalize(entry.DestinationDomain, out var dest) ||
                string.Equals(dest, localDomain, StringComparison.Ordinal) ||
                string.Equals(dest, senderDomain, StringComparison.Ordinal) ||
                entry.HopCount < 1 ||
                entry.PathDomains is null ||
                entry.PathDomains.Count != entry.HopCount + 1)
            {
                rejected++;
                continue;
            }

            var localHopCount = entry.HopCount + 1;
            if (localHopCount > maxHops)
            {
                rejected++;
                continue;
            }

            var normalizedPath = new List<string>(entry.PathDomains.Count);
            var seen = new HashSet<string>(StringComparer.Ordinal);
            var valid = true;

            for (var i = 0; i < entry.PathDomains.Count; i++)
            {
                if (!FederationDomain.TryNormalize(entry.PathDomains[i], out var hop))
                {
                    valid = false;
                    break;
                }
                // Reject loops containing local domain or duplicate hops.
                if (string.Equals(hop, localDomain, StringComparison.Ordinal) || !seen.Add(hop))
                {
                    valid = false;
                    break;
                }
                normalizedPath.Add(hop);
            }

            if (!valid ||
                !string.Equals(normalizedPath[0], senderDomain, StringComparison.Ordinal) ||
                !string.Equals(normalizedPath[^1], dest, StringComparison.Ordinal))
            {
                rejected++;
                continue;
            }

            accepted.Add(new MeshRouteEntry(
                DestinationDomain: dest,
                NextHopDomain: senderDomain,
                HopCount: localHopCount,
                PathDomains: normalizedPath,
                SourceAnnouncerDomain: senderDomain,
                AdvertisedAtUtc: announcement.IssuedAtUtc,
                ExpiresAtUtc: expiresAt,
                IsStatic: false));
        }

        lock (_lock)
        {
            // Remove previous routes announced by this sender (so withdrawn routes disappear immediately)
            // and prune any expired entries across the table.
            var emptyDests = new List<string>();
            foreach (var (destKey, list) in _dynamicRoutes)
            {
                list.RemoveAll(r =>
                    string.Equals(r.SourceAnnouncerDomain, senderDomain, StringComparison.Ordinal) ||
                    r.ExpiresAtUtc <= ts);
                if (list.Count == 0)
                    emptyDests.Add(destKey);
            }
            foreach (var key in emptyDests)
                _dynamicRoutes.Remove(key);

            foreach (var route in accepted)
            {
                if (!_dynamicRoutes.TryGetValue(route.DestinationDomain, out var list))
                {
                    list = new List<MeshRouteEntry>();
                    _dynamicRoutes[route.DestinationDomain] = list;
                }
                list.Add(route);
            }
        }

        return new MergeAnnouncementResult(true, accepted.Count, rejected);
    }

    /// <summary>
    /// Builds a signed path-vector route announcement from this server's direct transit peers
    /// plus healthy non-expired learned routes that fit within <c>EffectiveMaxHops</c>.
    /// </summary>
    public S2SRouteAnnouncementRequest BuildSignedAnnouncement(
        IFederationSigner signer,
        DateTimeOffset? now = null)
    {
        var opts = _options.CurrentValue;
        var ts = now ?? _clock();
        var localDomain = FederationDomain.NormalizeOrThrow(opts.ServerDomain, nameof(opts.ServerDomain));
        var maxHops = opts.Relay.EffectiveMaxHops;
        var maxDestinations = opts.Relay.EffectiveMaxRouteAnnouncementDestinations;
        var ttl = TimeSpan.FromSeconds(opts.Relay.EffectiveRouteTtlSeconds);

        // Pick best route per destination (prefer lowest hop count).
        var bestByDest = new Dictionary<string, S2SRouteEntryDto>(StringComparer.Ordinal);

        // 1. Direct enabled peers (1 hop from us)
        foreach (var peer in _peerRegistry.GetEnabledPeers())
        {
            if (!FederationDomain.TryNormalize(peer.Domain, out var peerDom)) continue;
            if (string.Equals(peerDom, localDomain, StringComparison.Ordinal)) continue;
            if (_peerCircuitBreaker.IsOpen(peerDom)) continue;

            bestByDest[peerDom] = new S2SRouteEntryDto(
                DestinationDomain: peerDom,
                HopCount: 1,
                PathDomains: [localDomain, peerDom]);
        }

        // 2. Dynamic learned routes with room for at least 1 more hop (HopCount < maxHops)
        lock (_lock)
        {
            foreach (var (dest, list) in _dynamicRoutes)
            {
                if (string.Equals(dest, localDomain, StringComparison.Ordinal)) continue;
                foreach (var r in list
                    .Where(x => x.ExpiresAtUtc > ts && x.HopCount < maxHops)
                    .OrderBy(x => x.HopCount))
                {
                    if (IsRouteCircuitOpen(dest, r.NextHopDomain, ts) || _peerCircuitBreaker.IsOpen(r.NextHopDomain))
                        continue;

                    if (r.PathDomains.Contains(localDomain, StringComparer.Ordinal))
                        continue;

                    if (!bestByDest.TryGetValue(dest, out var existing) || r.HopCount < existing.HopCount)
                    {
                        var path = new List<string>(r.PathDomains.Count + 1) { localDomain };
                        path.AddRange(r.PathDomains);
                        bestByDest[dest] = new S2SRouteEntryDto(dest, r.HopCount, path);
                    }
                    break;
                }
            }
        }

        var exported = bestByDest.Values
            .OrderBy(r => r.HopCount)
            .ThenBy(r => r.DestinationDomain, StringComparer.Ordinal)
            .Take(maxDestinations)
            .ToList();

        return RelayEnvelopeCrypto.SignRouteAnnouncement(signer, localDomain, exported, ttl, ts);
    }

    /// <summary>
    /// Selects up to <paramref name="maxCandidates"/> distinct healthy relay next-hops toward
    /// <paramref name="destinationDomain"/>, preferring static overrides, lowest hop count,
    /// and node-disjoint intermediate paths when multiple paths exist.
    /// </summary>
    public IReadOnlyList<string> SelectRelayCandidates(
        string destinationDomain,
        IReadOnlyCollection<string>? excludeDomains = null,
        int? maxCandidates = null,
        DateTimeOffset? now = null)
    {
        var opts = _options.CurrentValue;
        if (!opts.Enabled || !opts.Relay.Enabled) return Array.Empty<string>();
        if (!FederationDomain.TryNormalize(destinationDomain, out var normDest)) return Array.Empty<string>();

        var ts = now ?? _clock();
        var limit = Math.Clamp(maxCandidates ?? opts.Relay.EffectiveMaxDisjointFailoverPaths, 1, 5);
        FederationDomain.TryNormalize(opts.ServerDomain, out var localDomain);

        var excluded = new HashSet<string>(StringComparer.Ordinal);
        if (!string.IsNullOrEmpty(localDomain)) excluded.Add(localDomain);
        excluded.Add(normDest);
        if (excludeDomains is not null)
        {
            foreach (var d in excludeDomains)
            {
                if (FederationDomain.TryNormalize(d, out var nd))
                    excluded.Add(nd);
            }
        }

        bool IsEligibleNextHop(string hop)
        {
            if (excluded.Contains(hop)) return false;
            var peer = _peerRegistry.GetEnabledPeer(hop);
            if (peer is null || !peer.AllowRelayTransit) return false;
            if (_peerCircuitBreaker.IsOpen(hop)) return false;
            if (IsRouteCircuitOpen(normDest, hop, ts)) return false;
            return true;
        }

        var chosen = new List<string>(limit);
        var chosenSet = new HashSet<string>(StringComparer.Ordinal);
        var chosenIntermediates = new HashSet<string>(StringComparer.Ordinal);

        // Tier 1: Explicit static admin override routes for this destination
        foreach (var sr in opts.Relay.StaticRoutes)
        {
            if (!FederationDomain.TryNormalize(sr.DestinationDomain, out var srDest) ||
                !string.Equals(srDest, normDest, StringComparison.Ordinal))
                continue;

            foreach (var relayPeer in sr.RelayPeers)
            {
                if (chosen.Count >= limit) return chosen;
                if (!FederationDomain.TryNormalize(relayPeer, out var normHop)) continue;
                if (chosenSet.Contains(normHop) || !IsEligibleNextHop(normHop)) continue;
                chosen.Add(normHop);
                chosenSet.Add(normHop);
                chosenIntermediates.Add(normHop);
            }
        }

        // Tier 2: Dynamic learned path-vector routes (prefer disjoint intermediate nodes first)
        List<MeshRouteEntry> dynamicSnapshot;
        lock (_lock)
        {
            dynamicSnapshot = _dynamicRoutes.TryGetValue(normDest, out var list)
                ? list.Where(r => r.ExpiresAtUtc > ts).ToList()
                : new List<MeshRouteEntry>();
        }

        var eligibleDynamic = dynamicSnapshot
            .Where(r => !chosenSet.Contains(r.NextHopDomain) && IsEligibleNextHop(r.NextHopDomain))
            .Where(r => !r.PathDomains.Take(r.PathDomains.Count - 1).Any(excluded.Contains))
            .OrderBy(r => r.HopCount)
            .ThenBy(r => GetHealthPenalty(normDest, r.NextHopDomain))
            .ThenByDescending(r => GetLastSuccess(normDest, r.NextHopDomain) ?? DateTimeOffset.MinValue)
            .ThenBy(r => r.NextHopDomain, StringComparer.Ordinal)
            .ToList();

        // Pass 2a: node-disjoint intermediates
        foreach (var r in eligibleDynamic)
        {
            if (chosen.Count >= limit) return chosen;
            if (chosenSet.Contains(r.NextHopDomain)) continue;
            var intermediates = r.PathDomains.Take(Math.Max(0, r.PathDomains.Count - 1)).ToList();
            if (intermediates.Any(chosenIntermediates.Contains)) continue;
            chosen.Add(r.NextHopDomain);
            chosenSet.Add(r.NextHopDomain);
            foreach (var node in intermediates) chosenIntermediates.Add(node);
        }

        // Pass 2b: fallback to any remaining distinct next-hop
        foreach (var r in eligibleDynamic)
        {
            if (chosen.Count >= limit) return chosen;
            if (chosenSet.Contains(r.NextHopDomain)) continue;
            chosen.Add(r.NextHopDomain);
            chosenSet.Add(r.NextHopDomain);
        }

        // Tier 3: Global static fallback relay peers
        foreach (var relayPeer in opts.Relay.DefaultRelayPeers)
        {
            if (chosen.Count >= limit) return chosen;
            if (!FederationDomain.TryNormalize(relayPeer, out var normHop)) continue;
            if (chosenSet.Contains(normHop) || !IsEligibleNextHop(normHop)) continue;
            chosen.Add(normHop);
            chosenSet.Add(normHop);
        }

        return chosen;
    }

    public void RecordRelayAccepted(string destinationDomain, string nextHopDomain, Guid relayId, DateTimeOffset? now = null)
    {
        if (relayId == Guid.Empty) return;
        if (!FederationDomain.TryNormalize(destinationDomain, out var normDest)) return;
        if (!FederationDomain.TryNormalize(nextHopDomain, out var normHop)) return;

        var ts = now ?? _clock();
        var state = _health.GetOrAdd(HealthKey(normDest, normHop), _ => new RouteHealthState());
        lock (state)
        {
            state.PendingReceipts[relayId] = ts;
        }
        _pendingRelayIndex[relayId] = (normDest, normHop);
    }

    public bool RecordRelayReceipt(Guid relayId, string destinationDomain, DateTimeOffset? now = null)
    {
        if (relayId == Guid.Empty) return false;
        if (!FederationDomain.TryNormalize(destinationDomain, out var normDest)) return false;

        if (!_pendingRelayIndex.TryRemove(relayId, out var pair))
            return false;

        if (!string.Equals(pair.DestinationDomain, normDest, StringComparison.Ordinal))
        {
            _pendingRelayIndex.TryAdd(relayId, pair);
            return false;
        }

        var ts = now ?? _clock();
        var state = _health.GetOrAdd(HealthKey(pair.DestinationDomain, pair.NextHopDomain), _ => new RouteHealthState());
        lock (state)
        {
            state.PendingReceipts.Remove(relayId);
            state.ConsecutiveFailures = 0;
            state.ConsecutiveMissingReceipts = 0;
            state.CircuitOpenedUntil = null;
            state.LastSuccessAt = ts;
            state.LastError = null;
        }
        return true;
    }

    /// <summary>
    /// Scans pending unacknowledged relay packets older than <c>BlackHoleGraceSeconds</c>.
    /// When missing receipts hit <c>BlackHoleThreshold</c>, trips the route's circuit breaker.
    /// </summary>
    public int SweepExpiredReceipts(DateTimeOffset? now = null)
    {
        var opts = _options.CurrentValue;
        var ts = now ?? _clock();
        var grace = TimeSpan.FromSeconds(opts.Relay.EffectiveBlackHoleGraceSeconds);
        var threshold = opts.Relay.EffectiveBlackHoleThreshold;
        var openDuration = TimeSpan.FromSeconds(opts.Relay.EffectiveRouteCircuitOpenSeconds);
        var tripped = 0;

        foreach (var (key, state) in _health)
        {
            List<Guid>? expired = null;
            lock (state)
            {
                foreach (var (relayId, sentAt) in state.PendingReceipts)
                {
                    if (ts - sentAt >= grace)
                    {
                        expired ??= new List<Guid>();
                        expired.Add(relayId);
                    }
                }

                if (expired is not null)
                {
                    foreach (var relayId in expired)
                    {
                        state.PendingReceipts.Remove(relayId);
                        _pendingRelayIndex.TryRemove(relayId, out _);
                        state.ConsecutiveMissingReceipts++;
                    }

                    if (state.ConsecutiveMissingReceipts >= threshold &&
                        (state.CircuitOpenedUntil is null || ts >= state.CircuitOpenedUntil.Value))
                    {
                        state.CircuitOpenedUntil = ts.Add(openDuration);
                        state.LastError = $"Black-hole breaker tripped: {state.ConsecutiveMissingReceipts} missing relay receipts.";
                        tripped++;
                    }
                }
            }
        }

        return tripped;
    }

    public void RecordRouteFailure(string destinationDomain, string nextHopDomain, string? error = null, DateTimeOffset? now = null)
    {
        if (!FederationDomain.TryNormalize(destinationDomain, out var normDest)) return;
        if (!FederationDomain.TryNormalize(nextHopDomain, out var normHop)) return;

        var opts = _options.CurrentValue;
        var ts = now ?? _clock();
        var threshold = Math.Max(1, opts.CircuitBreakerFailureThreshold);
        var openDuration = TimeSpan.FromSeconds(opts.Relay.EffectiveRouteCircuitOpenSeconds);

        var state = _health.GetOrAdd(HealthKey(normDest, normHop), _ => new RouteHealthState());
        lock (state)
        {
            state.ConsecutiveFailures++;
            state.LastError = error;
            if (state.ConsecutiveFailures >= threshold)
            {
                state.CircuitOpenedUntil = ts.Add(openDuration);
            }
        }
    }

    public void RecordRouteSuccess(string destinationDomain, string nextHopDomain, DateTimeOffset? now = null)
    {
        if (!FederationDomain.TryNormalize(destinationDomain, out var normDest)) return;
        if (!FederationDomain.TryNormalize(nextHopDomain, out var normHop)) return;

        var ts = now ?? _clock();
        var state = _health.GetOrAdd(HealthKey(normDest, normHop), _ => new RouteHealthState());
        lock (state)
        {
            state.ConsecutiveFailures = 0;
            state.LastSuccessAt = ts;
            if (state.ConsecutiveMissingReceipts == 0)
            {
                state.CircuitOpenedUntil = null;
                state.LastError = null;
            }
        }
    }

    public bool IsRouteCircuitOpen(string destinationDomain, string nextHopDomain, DateTimeOffset? now = null)
    {
        if (!_health.TryGetValue(HealthKey(destinationDomain, nextHopDomain), out var state))
            return false;

        var ts = now ?? _clock();
        lock (state)
        {
            if (state.CircuitOpenedUntil is null) return false;
            if (ts >= state.CircuitOpenedUntil.Value)
            {
                state.CircuitOpenedUntil = null;
                return false;
            }
            return true;
        }
    }

    public MeshRouteHealthSnapshot GetHealthSnapshot(string destinationDomain, string nextHopDomain, DateTimeOffset? now = null)
    {
        var normDest = FederationDomain.NormalizeOrThrow(destinationDomain, nameof(destinationDomain));
        var normHop = FederationDomain.NormalizeOrThrow(nextHopDomain, nameof(nextHopDomain));
        if (!_health.TryGetValue(HealthKey(normDest, normHop), out var state))
            return new MeshRouteHealthSnapshot(normDest, normHop, false, 0, 0, 0, null, null, null);

        var ts = now ?? _clock();
        lock (state)
        {
            var isOpen = state.CircuitOpenedUntil is not null && ts < state.CircuitOpenedUntil.Value;
            return new MeshRouteHealthSnapshot(
                normDest,
                normHop,
                isOpen,
                state.ConsecutiveFailures,
                state.ConsecutiveMissingReceipts,
                state.PendingReceipts.Count,
                state.CircuitOpenedUntil,
                state.LastSuccessAt,
                state.LastError);
        }
    }

    public IReadOnlyList<MeshRouteEntry> GetRoutesSnapshot(string? destinationDomain = null, DateTimeOffset? now = null)
    {
        var ts = now ?? _clock();
        lock (_lock)
        {
            if (!string.IsNullOrWhiteSpace(destinationDomain))
            {
                if (!FederationDomain.TryNormalize(destinationDomain, out var normDest))
                    return Array.Empty<MeshRouteEntry>();
                return _dynamicRoutes.TryGetValue(normDest, out var list)
                    ? list.Where(r => r.ExpiresAtUtc > ts).OrderBy(r => r.HopCount).ToList()
                    : Array.Empty<MeshRouteEntry>();
            }

            return _dynamicRoutes.Values
                .SelectMany(l => l)
                .Where(r => r.ExpiresAtUtc > ts)
                .OrderBy(r => r.DestinationDomain, StringComparer.Ordinal)
                .ThenBy(r => r.HopCount)
                .ToList();
        }
    }

    private int GetHealthPenalty(string dest, string nextHop)
    {
        if (!_health.TryGetValue(HealthKey(dest, nextHop), out var state))
            return 0;
        lock (state)
            return state.ConsecutiveFailures + (state.ConsecutiveMissingReceipts * 2);
    }

    /// <summary>Exports non-expired dynamic routes learned from <paramref name="senderDomain"/> (used by Redis sync).</summary>
    public IReadOnlyList<MeshRouteEntry> ExportDynamicRoutesBySender(string senderDomain, DateTimeOffset now)
    {
        if (!FederationDomain.TryNormalize(senderDomain, out var normSender))
            return Array.Empty<MeshRouteEntry>();

        lock (_lock)
        {
            return _dynamicRoutes.Values
                .SelectMany(l => l)
                .Where(r => r.ExpiresAtUtc > now && string.Equals(r.SourceAnnouncerDomain, normSender, StringComparison.Ordinal))
                .ToList();
        }
    }

    /// <summary>Replaces the in-memory dynamic route cache with a synchronized snapshot (used by Redis sync).</summary>
    public void ReplaceDynamicRoutesForSync(IEnumerable<MeshRouteEntry> routes, DateTimeOffset now)
    {
        var rebuilt = new Dictionary<string, List<MeshRouteEntry>>(StringComparer.Ordinal);
        foreach (var route in routes)
        {
            if (route is null || route.ExpiresAtUtc <= now)
                continue;
            if (!FederationDomain.TryNormalize(route.DestinationDomain, out var normDest))
                continue;
            if (!rebuilt.TryGetValue(normDest, out var list))
            {
                list = new List<MeshRouteEntry>();
                rebuilt[normDest] = list;
            }
            list.Add(route);
        }

        lock (_lock)
        {
            _dynamicRoutes.Clear();
            foreach (var (dest, list) in rebuilt)
                _dynamicRoutes[dest] = list;
        }
    }

    /// <summary>Exports all currently open per-route circuit breakers so tripped black-hole states can sync across replicas.</summary>
    public IReadOnlyList<(string DestinationDomain, string NextHopDomain, DateTimeOffset OpenedUntilUtc, string? LastError)> ExportOpenedRouteCircuits(DateTimeOffset now)
    {
        var opened = new List<(string, string, DateTimeOffset, string?)>();
        foreach (var (key, state) in _health)
        {
            var sep = key.IndexOf(' ');
            if (sep <= 0 || sep >= key.Length - 1) continue;
            lock (state)
            {
                if (state.CircuitOpenedUntil is DateTimeOffset until && until > now)
                    opened.Add((key[..sep], key[(sep + 1)..], until, state.LastError));
            }
        }
        return opened;
    }

    private DateTimeOffset? GetLastSuccess(string dest, string nextHop)
    {
        if (!_health.TryGetValue(HealthKey(dest, nextHop), out var state))
            return null;
        lock (state)
            return state.LastSuccessAt;
    }
}
