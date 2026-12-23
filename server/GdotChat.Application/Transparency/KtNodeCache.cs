namespace GdotChat.Application.Transparency;

/// <summary>
/// PERF-11 (Option 3): bounded in-memory cache of complete KT Merkle subtree hashes.
/// Only public SHA-256 subtree hashes are stored, and complete subtrees of an append-only log are
/// immutable, so cached entries can never go stale. Implementations must be thread-safe.
/// </summary>
public interface IKtNodeCache
{
    int Capacity { get; }
    int Count { get; }
    long Hits { get; }
    long Misses { get; }

    /// <summary>Returns a copy of the cached hash (callers may not mutate the cached bytes).</summary>
    bool TryGet(int level, long nodeIndex, out byte[] hash);

    void Set(int level, long nodeIndex, ReadOnlySpan<byte> hash);

    void Clear();
}

/// <summary>
/// Thread-safe LRU cache keyed by (Level, NodeIndex). Holds at most <see cref="Capacity"/> entries
/// (default 16,384 ≈ 1.5 MB). Capacity 0 disables caching.
/// </summary>
public sealed class BoundedKtNodeCache : IKtNodeCache
{
    public const int DefaultCapacity = 16_384;

    private readonly record struct Key(int Level, long NodeIndex);

    private readonly object _gate = new();
    private readonly Dictionary<Key, LinkedListNode<(Key Key, byte[] Hash)>> _map;
    private readonly LinkedList<(Key Key, byte[] Hash)> _lru = new();
    private long _hits;
    private long _misses;

    public BoundedKtNodeCache(int capacity = DefaultCapacity)
    {
        if (capacity < 0) throw new ArgumentOutOfRangeException(nameof(capacity));
        Capacity = capacity;
        _map = new Dictionary<Key, LinkedListNode<(Key, byte[])>>(Math.Min(capacity, 1024));
    }

    public int Capacity { get; }

    public int Count { get { lock (_gate) return _map.Count; } }
    public long Hits { get { lock (_gate) return _hits; } }
    public long Misses { get { lock (_gate) return _misses; } }

    public bool TryGet(int level, long nodeIndex, out byte[] hash)
    {
        lock (_gate)
        {
            if (Capacity > 0 && _map.TryGetValue(new Key(level, nodeIndex), out var node))
            {
                _lru.Remove(node);
                _lru.AddFirst(node);
                _hits++;
                hash = (byte[])node.Value.Hash.Clone();
                return true;
            }
            _misses++;
        }
        hash = [];
        return false;
    }

    public void Set(int level, long nodeIndex, ReadOnlySpan<byte> hash)
    {
        if (Capacity == 0 || level < 1) return;
        var key = new Key(level, nodeIndex);
        var copy = hash.ToArray();
        lock (_gate)
        {
            if (_map.TryGetValue(key, out var existing))
            {
                existing.Value = (key, copy);
                _lru.Remove(existing);
                _lru.AddFirst(existing);
                return;
            }
            var node = _lru.AddFirst((key, copy));
            _map[key] = node;
            if (_map.Count > Capacity)
            {
                var last = _lru.Last!;
                _lru.RemoveLast();
                _map.Remove(last.Value.Key);
            }
        }
    }

    public void Clear()
    {
        lock (_gate)
        {
            _map.Clear();
            _lru.Clear();
        }
    }
}
