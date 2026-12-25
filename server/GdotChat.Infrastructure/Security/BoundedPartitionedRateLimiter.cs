using System.Threading.RateLimiting;

namespace GdotChat.Infrastructure.Security;

/// <summary>
/// SEC-33: thread-safe, memory-bounded <see cref="PartitionedRateLimiter{TResource}"/> with
/// configurable fixed-window limits, idle partition eviction driven by <see cref="TimeProvider"/>,
/// and a hard <c>MaxPartitions</c> cap using O(1) LRU eviction.
///
/// NOTE: Limits are enforced in-process per server instance (single-server mode).
/// A Redis-backed distributed limiter is tracked as future work for multi-instance deployments.
/// </summary>
public sealed class BoundedPartitionedRateLimiter<TKey> : PartitionedRateLimiter<TKey>
    where TKey : notnull
{
    private readonly int _permitLimit;
    private readonly TimeSpan _window;
    private readonly TimeSpan _idleTimeout;
    private readonly int _maxPartitions;
    private readonly TimeProvider _timeProvider;
    private readonly object _gate = new();
    private readonly Dictionary<TKey, Entry> _entries;
    private readonly LinkedList<TKey> _lru = new();
    private readonly ITimer? _sweepTimer;
    private DateTimeOffset _lastSweepAt;
    private bool _disposed;

    public BoundedPartitionedRateLimiter(
        int permitLimit,
        TimeSpan window,
        int maxPartitions = 10_000,
        TimeSpan? idleTimeout = null,
        TimeProvider? timeProvider = null,
        IEqualityComparer<TKey>? comparer = null,
        bool enablePeriodicSweep = true)
    {
        _permitLimit = permitLimit;
        _window = window >= TimeSpan.FromSeconds(1) ? window : TimeSpan.FromSeconds(1);
        _maxPartitions = Math.Max(1, maxPartitions);
        _idleTimeout = idleTimeout is { } t && t >= TimeSpan.FromSeconds(1) ? t : _window;
        _timeProvider = timeProvider ?? TimeProvider.System;
        _entries = new Dictionary<TKey, Entry>(comparer);
        _lastSweepAt = _timeProvider.GetUtcNow();

        if (enablePeriodicSweep)
        {
            var sweepInterval = _idleTimeout < TimeSpan.FromMinutes(1)
                ? _idleTimeout
                : TimeSpan.FromMinutes(1);
            _sweepTimer = _timeProvider.CreateTimer(
                static state => ((BoundedPartitionedRateLimiter<TKey>)state!).EvictIdle(),
                this,
                sweepInterval,
                sweepInterval);
        }
    }

    public int PermitLimit => _permitLimit;
    public TimeSpan Window => _window;
    public TimeSpan IdleTimeout => _idleTimeout;
    public int MaxPartitions => _maxPartitions;

    public int ActivePartitionCount
    {
        get
        {
            lock (_gate)
                return _entries.Count;
        }
    }

    public int EvictIdle()
    {
        lock (_gate)
        {
            if (_disposed || _entries.Count == 0)
                return 0;
            return EvictIdleCore(_timeProvider.GetUtcNow());
        }
    }

    public bool TryAcquirePermit(TKey partitionKey, out TimeSpan retryAfter)
    {
        using var lease = AttemptAcquire(partitionKey, 1);
        if (lease.IsAcquired)
        {
            retryAfter = TimeSpan.Zero;
            return true;
        }
        retryAfter = lease.TryGetMetadata(MetadataName.RetryAfter, out var ra) && ra > TimeSpan.Zero
            ? ra
            : _window;
        return false;
    }

    public override RateLimiterStatistics? GetStatistics(TKey resource)
    {
        lock (_gate)
        {
            if (!_entries.TryGetValue(resource, out var entry))
                return null;
            var now = _timeProvider.GetUtcNow();
            var available = now - entry.WindowStartedAt >= _window
                ? Math.Max(0, _permitLimit)
                : Math.Max(0, _permitLimit - entry.Count);
            return new RateLimiterStatistics
            {
                CurrentAvailablePermits = available,
                CurrentQueuedCount = 0,
                TotalSuccessfulLeases = entry.TotalAcquired,
                TotalFailedLeases = entry.TotalRejected,
            };
        }
    }

    protected override RateLimitLease AttemptAcquireCore(TKey resource, int permitCount)
    {
        if (permitCount < 0)
            throw new ArgumentOutOfRangeException(nameof(permitCount));

        if (_permitLimit <= 0 || permitCount > _permitLimit)
            return new BoundedLease(false, _window);

        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            var now = _timeProvider.GetUtcNow();

            // Amortized idle cleanup when partitions exist and enough time has passed.
            if (_entries.Count > 0 && now - _lastSweepAt >= _idleTimeout)
                EvictIdleCore(now);

            if (_entries.TryGetValue(resource, out var entry))
            {
                // Move to MRU head.
                _lru.Remove(entry.Node);
                _lru.AddFirst(entry.Node);
                entry.LastAccessedAt = now;

                if (now - entry.WindowStartedAt >= _window)
                {
                    entry.WindowStartedAt = now;
                    entry.Count = 0;
                }

                if (entry.Count + permitCount > _permitLimit)
                {
                    entry.TotalRejected++;
                    var remaining = _window - (now - entry.WindowStartedAt);
                    return new BoundedLease(false, remaining > TimeSpan.Zero ? remaining : TimeSpan.FromSeconds(1));
                }

                entry.Count += permitCount;
                entry.TotalAcquired++;
                return new BoundedLease(true, TimeSpan.Zero);
            }

            // Enforce hard memory cap: purge idle entries first, then drop the LRU entry.
            if (_entries.Count >= _maxPartitions)
            {
                EvictIdleCore(now);
                while (_entries.Count >= _maxPartitions && _lru.Last is { } oldest)
                {
                    _entries.Remove(oldest.Value);
                    _lru.RemoveLast();
                }
            }

            var node = _lru.AddFirst(resource);
            _entries[resource] = new Entry(node, now, permitCount, 1, 0);
            return new BoundedLease(true, TimeSpan.Zero);
        }
    }

    protected override ValueTask<RateLimitLease> AcquireAsyncCore(
        TKey resource,
        int permitCount,
        CancellationToken cancellationToken)
    {
        if (cancellationToken.IsCancellationRequested)
            return ValueTask.FromCanceled<RateLimitLease>(cancellationToken);
        return ValueTask.FromResult(AttemptAcquireCore(resource, permitCount));
    }

    protected override void Dispose(bool disposing)
    {
        if (!disposing) return;
        lock (_gate)
        {
            if (_disposed) return;
            _disposed = true;
            _sweepTimer?.Dispose();
            _entries.Clear();
            _lru.Clear();
        }
    }

    private int EvictIdleCore(DateTimeOffset now)
    {
        _lastSweepAt = now;
        var evicted = 0;
        // _lru is ordered MRU (head) -> LRU (tail), so scanning from tail stops at first fresh entry.
        while (_lru.Last is { } tail)
        {
            if (!_entries.TryGetValue(tail.Value, out var entry))
            {
                _lru.RemoveLast();
                continue;
            }
            if (now - entry.LastAccessedAt < _idleTimeout)
                break;

            _entries.Remove(tail.Value);
            _lru.RemoveLast();
            evicted++;
        }
        return evicted;
    }

    private sealed class Entry
    {
        public Entry(
            LinkedListNode<TKey> node,
            DateTimeOffset now,
            int count,
            long totalAcquired,
            long totalRejected)
        {
            Node = node;
            WindowStartedAt = now;
            LastAccessedAt = now;
            Count = count;
            TotalAcquired = totalAcquired;
            TotalRejected = totalRejected;
        }

        public LinkedListNode<TKey> Node { get; }
        public DateTimeOffset WindowStartedAt { get; set; }
        public DateTimeOffset LastAccessedAt { get; set; }
        public int Count { get; set; }
        public long TotalAcquired { get; set; }
        public long TotalRejected { get; set; }
    }

    private sealed class BoundedLease : RateLimitLease
    {
        private static readonly string[] RetryAfterMetadataNames = [MetadataName.RetryAfter.Name];
        private readonly bool _isAcquired;
        private readonly TimeSpan _retryAfter;

        public BoundedLease(bool isAcquired, TimeSpan retryAfter)
        {
            _isAcquired = isAcquired;
            _retryAfter = retryAfter;
        }

        public override bool IsAcquired => _isAcquired;

        public override IEnumerable<string> MetadataNames =>
            _isAcquired ? [] : RetryAfterMetadataNames;

        public override bool TryGetMetadata(string metadataName, out object? metadata)
        {
            if (!_isAcquired && metadataName == MetadataName.RetryAfter.Name)
            {
                metadata = _retryAfter;
                return true;
            }
            metadata = null;
            return false;
        }
    }
}
