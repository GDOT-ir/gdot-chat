using System.Collections.Concurrent;
using GdotChat.Application.Options;
using Microsoft.Extensions.Options;

namespace GdotChat.Application.Federation;

public enum FederationRateLimitCategory
{
    Lookup = 0,
    Send = 1,
    Media = 2,
}

public readonly record struct FederationDevicePeerRateLimitResult(
    bool Allowed,
    int RetryAfterSeconds,
    int Limit);

public interface IFederationDevicePeerRateLimiter
{
    FederationDevicePeerRateLimitResult TryAcquire(
        Guid deviceId,
        string destinationDomain,
        FederationRateLimitCategory category);

    FederationDevicePeerRateLimitResult TryAcquireAll(
        Guid deviceId,
        IReadOnlyCollection<string> destinationDomains,
        FederationRateLimitCategory category,
        out string? limitedDomain);
}

/// <summary>
/// SEC-01 Option 2: Thread-safe per-(deviceId, destinationDomain, category) sliding-window
/// fair-share rate limiter with bounded bucket eviction. Prevents any single device from
/// exhausting a server's outbound S2S budget to a remote peer or tripping the shared
/// <see cref="PeerCircuitBreaker"/> for other users, while keeping other peers and other
/// devices isolated.
/// </summary>
public sealed class FederationDevicePeerRateLimiter : IFederationDevicePeerRateLimiter
{
    private readonly record struct BucketKey(
        Guid DeviceId,
        string DestinationDomain,
        FederationRateLimitCategory Category);

    private sealed class BucketState
    {
        public Queue<DateTimeOffset> Hits { get; } = new();
        public DateTimeOffset LastSeenUtc { get; set; }
    }

    private readonly IOptionsMonitor<FederationOptions> _options;
    private readonly TimeProvider _timeProvider;
    private readonly ConcurrentDictionary<BucketKey, BucketState> _buckets = new();
    private readonly object _evictionLock = new();

    public FederationDevicePeerRateLimiter(
        IOptionsMonitor<FederationOptions> options,
        TimeProvider? timeProvider = null)
    {
        _options = options;
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    public int BucketCount => _buckets.Count;

    public FederationDevicePeerRateLimitResult TryAcquire(
        Guid deviceId,
        string destinationDomain,
        FederationRateLimitCategory category)
    {
        var opts = _options.CurrentValue;
        var limit = GetLimit(opts, category);
        if (limit <= 0)
            return new FederationDevicePeerRateLimitResult(true, 0, 0);

        var normalizedDomain = NormalizeDomain(destinationDomain);
        var window = TimeSpan.FromSeconds(Math.Max(1, opts.DevicePeerRateLimitWindowSeconds));
        var now = _timeProvider.GetUtcNow();
        var cutoff = now - window;

        var key = new BucketKey(deviceId, normalizedDomain, category);
        var bucket = GetOrCreateBucket(key, now, cutoff, opts.DevicePeerRateLimitMaxBuckets);

        lock (bucket)
        {
            Prune(bucket, cutoff);
            bucket.LastSeenUtc = now;

            if (bucket.Hits.Count >= limit)
            {
                var retryAfter = ComputeRetryAfterSeconds(bucket.Hits.Peek(), window, now);
                return new FederationDevicePeerRateLimitResult(false, retryAfter, limit);
            }

            bucket.Hits.Enqueue(now);
            return new FederationDevicePeerRateLimitResult(true, 0, limit);
        }
    }

    public FederationDevicePeerRateLimitResult TryAcquireAll(
        Guid deviceId,
        IReadOnlyCollection<string> destinationDomains,
        FederationRateLimitCategory category,
        out string? limitedDomain)
    {
        limitedDomain = null;
        if (destinationDomains.Count == 0)
            return new FederationDevicePeerRateLimitResult(true, 0, 0);

        var opts = _options.CurrentValue;
        var limit = GetLimit(opts, category);
        if (limit <= 0)
            return new FederationDevicePeerRateLimitResult(true, 0, 0);

        var distinctDomains = destinationDomains
            .Select(NormalizeDomain)
            .Distinct(StringComparer.Ordinal)
            .OrderBy(d => d, StringComparer.Ordinal)
            .ToArray();

        if (distinctDomains.Length == 1)
        {
            var single = TryAcquire(deviceId, distinctDomains[0], category);
            if (!single.Allowed)
                limitedDomain = distinctDomains[0];
            return single;
        }

        var window = TimeSpan.FromSeconds(Math.Max(1, opts.DevicePeerRateLimitWindowSeconds));
        var now = _timeProvider.GetUtcNow();
        var cutoff = now - window;

        var acquired = new List<(string Domain, BucketState Bucket)>(distinctDomains.Length);
        foreach (var domain in distinctDomains)
        {
            var key = new BucketKey(deviceId, domain, category);
            var bucket = GetOrCreateBucket(key, now, cutoff, opts.DevicePeerRateLimitMaxBuckets);
            acquired.Add((domain, bucket));
        }

        // Acquire bucket locks in deterministic domain order to prevent deadlocks and keep
        // multi-peer checks atomic (if any peer is over budget, none of the peers are charged).
        var lockedCount = 0;
        try
        {
            foreach (var (_, bucket) in acquired)
            {
                Monitor.Enter(bucket);
                lockedCount++;
            }

            foreach (var (domain, bucket) in acquired)
            {
                Prune(bucket, cutoff);
                bucket.LastSeenUtc = now;

                if (bucket.Hits.Count >= limit)
                {
                    limitedDomain = domain;
                    var retryAfter = ComputeRetryAfterSeconds(bucket.Hits.Peek(), window, now);
                    return new FederationDevicePeerRateLimitResult(false, retryAfter, limit);
                }
            }

            foreach (var (_, bucket) in acquired)
            {
                bucket.Hits.Enqueue(now);
            }

            return new FederationDevicePeerRateLimitResult(true, 0, limit);
        }
        finally
        {
            for (var i = lockedCount - 1; i >= 0; i--)
            {
                Monitor.Exit(acquired[i].Bucket);
            }
        }
    }

    private BucketState GetOrCreateBucket(
        BucketKey key,
        DateTimeOffset now,
        DateTimeOffset cutoff,
        int maxBucketsSetting)
    {
        if (_buckets.TryGetValue(key, out var existing))
            return existing;

        var maxBuckets = Math.Max(1, maxBucketsSetting);
        if (_buckets.Count >= maxBuckets)
        {
            EvictIfNeeded(cutoff, maxBuckets);
        }

        return _buckets.GetOrAdd(key, _ => new BucketState { LastSeenUtc = now });
    }

    private void EvictIfNeeded(DateTimeOffset cutoff, int maxBuckets)
    {
        lock (_evictionLock)
        {
            if (_buckets.Count < maxBuckets)
                return;

            // Pass 1: evict expired buckets whose last activity is outside the sliding window.
            foreach (var kvp in _buckets)
            {
                var expired = false;
                lock (kvp.Value)
                {
                    Prune(kvp.Value, cutoff);
                    if (kvp.Value.Hits.Count == 0 && kvp.Value.LastSeenUtc <= cutoff)
                        expired = true;
                }

                if (expired)
                    _buckets.TryRemove(kvp.Key, out _);
            }

            if (_buckets.Count < maxBuckets)
                return;

            // Pass 2: hard cap — evict oldest buckets so memory stays strictly bounded.
            var toRemove = Math.Max(1, _buckets.Count - maxBuckets + 1);
            var oldest = _buckets
                .Select(kvp =>
                {
                    DateTimeOffset lastSeen;
                    lock (kvp.Value)
                    {
                        lastSeen = kvp.Value.LastSeenUtc;
                    }
                    return (kvp.Key, LastSeen: lastSeen);
                })
                .OrderBy(x => x.LastSeen)
                .Take(toRemove)
                .ToList();

            foreach (var item in oldest)
            {
                _buckets.TryRemove(item.Key, out _);
            }
        }
    }

    private static void Prune(BucketState bucket, DateTimeOffset cutoff)
    {
        while (bucket.Hits.Count > 0 && bucket.Hits.Peek() <= cutoff)
            bucket.Hits.Dequeue();
    }

    private static int ComputeRetryAfterSeconds(DateTimeOffset oldestHit, TimeSpan window, DateTimeOffset now)
    {
        var remaining = (oldestHit + window) - now;
        var seconds = (int)Math.Ceiling(remaining.TotalSeconds);
        return Math.Max(1, seconds);
    }

    private static int GetLimit(FederationOptions opts, FederationRateLimitCategory category) =>
        category switch
        {
            FederationRateLimitCategory.Lookup => opts.PerDevicePerPeerLookupPerMinute,
            FederationRateLimitCategory.Send => opts.PerDevicePerPeerSendPerMinute,
            FederationRateLimitCategory.Media => opts.PerDevicePerPeerMediaPerMinute,
            _ => 0,
        };

    private static string NormalizeDomain(string domain) =>
        FederationDomain.TryNormalize(domain, out var normalized)
            ? normalized
            : domain.Trim().ToLowerInvariant();
}
