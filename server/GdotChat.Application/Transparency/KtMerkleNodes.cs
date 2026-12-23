namespace GdotChat.Application.Transparency;

/// <summary>Coordinates of a stored complete subtree: Level 0 = a single leaf in kt_leaves, Level &gt;= 1 = kt_tree_nodes.</summary>
public readonly record struct KtNodeCoord(int Level, long NodeIndex);

/// <summary>
/// PERF-11: RFC 9162 roots and proofs computed from stored complete subtrees (O(log N) nodes)
/// instead of from the full leaf list. Every result is byte-for-byte identical to
/// <see cref="MerkleTree"/> over the same leaves.
///
/// A "view" is a leaf list of <c>viewSize</c> leaves. Its first <c>storedLeaves</c> leaves are the real
/// log (whose complete subtrees are persisted); optionally one extra in-memory leaf sits at index
/// <c>storedLeaves</c> (the test-only fork hook's phantom leaf). Any range [s, e) that is an aligned
/// power-of-two block inside the stored leaves is read directly from storage.
/// </summary>
public static class KtMerkleNodes
{
    public static int LevelOf(long size)
    {
        var level = 0;
        while (size > 1) { size >>= 1; level++; }
        return level;
    }

    public static bool IsPowerOfTwo(long n) => n > 0 && (n & (n - 1)) == 0;

    /// <summary>Largest power of two strictly smaller than n (n &gt;= 2). Same as MerkleTree.SplitPoint.</summary>
    public static long SplitPoint(long n)
    {
        long k = 1;
        while (k << 1 < n) k <<= 1;
        return k;
    }

    private static bool IsStoredBlock(long start, long end, long storedLeaves)
    {
        var n = end - start;
        return IsPowerOfTwo(n) && start % n == 0 && end <= storedLeaves;
    }

    /// <summary>The complete-subtree frontier of the first <paramref name="size"/> stored leaves (one node per set bit).</summary>
    public static List<KtNodeCoord> Frontier(long size)
    {
        var result = new List<KtNodeCoord>();
        long pos = 0;
        for (var level = 62; level >= 0; level--)
        {
            var block = 1L << level;
            if ((size & block) == 0) continue;
            result.Add(new KtNodeCoord(level, pos >> level));
            pos += block;
        }
        return result;
    }

    /// <summary>Folds frontier hashes (left to right, largest block first) into the RFC 9162 root.</summary>
    public static byte[] FoldFrontier(IReadOnlyList<byte[]> leftToRight)
    {
        if (leftToRight.Count == 0) return MerkleTree.EmptyRoot();
        var acc = leftToRight[^1];
        for (var i = leftToRight.Count - 2; i >= 0; i--)
            acc = MerkleTree.NodeHash(leftToRight[i], acc);
        return acc;
    }

    /// <summary>Collects every stored node needed to compute the Merkle hash of leaves [start, end).</summary>
    public static void CollectRange(long start, long end, long storedLeaves, ISet<KtNodeCoord> into)
    {
        var n = end - start;
        if (n <= 0) return;
        if (IsStoredBlock(start, end, storedLeaves))
        {
            var level = LevelOf(n);
            into.Add(new KtNodeCoord(level, start >> level));
            return;
        }
        if (n == 1) return; // the in-memory extra leaf
        var k = SplitPoint(n);
        CollectRange(start, start + k, storedLeaves, into);
        CollectRange(start + k, end, storedLeaves, into);
    }

    /// <summary>Merkle hash of leaves [start, end) (end == start gives the empty root).</summary>
    public static byte[] RangeHash(long start, long end, long storedLeaves, byte[]? extraLeaf, IReadOnlyDictionary<KtNodeCoord, byte[]> nodes)
    {
        var n = end - start;
        if (n == 0) return MerkleTree.EmptyRoot();
        if (IsStoredBlock(start, end, storedLeaves))
        {
            var level = LevelOf(n);
            return Lookup(nodes, new KtNodeCoord(level, start >> level));
        }
        if (n == 1)
        {
            if (extraLeaf is not null && start == storedLeaves) return extraLeaf;
            throw new InvalidOperationException($"KT log is missing leaf {start}.");
        }
        var k = SplitPoint(n);
        return MerkleTree.NodeHash(
            RangeHash(start, start + k, storedLeaves, extraLeaf, nodes),
            RangeHash(start + k, end, storedLeaves, extraLeaf, nodes));
    }

    private static byte[] Lookup(IReadOnlyDictionary<KtNodeCoord, byte[]> nodes, KtNodeCoord c) =>
        nodes.TryGetValue(c, out var h)
            ? h
            : throw new InvalidOperationException($"KT tree node (level {c.Level}, index {c.NodeIndex}) is missing.");

    /// <summary>Root of the first <paramref name="viewSize"/> leaves of the view.</summary>
    public static byte[] Root(long viewSize, long storedLeaves, byte[]? extraLeaf, IReadOnlyDictionary<KtNodeCoord, byte[]> nodes) =>
        RangeHash(0, viewSize, storedLeaves, extraLeaf, nodes);

    /// <summary>Sibling ranges of PATH(index, viewSize), in proof order.</summary>
    public static List<(long Start, long End)> InclusionRanges(long index, long viewSize)
    {
        if (index < 0 || index >= viewSize) throw new ArgumentOutOfRangeException(nameof(index));
        var ranges = new List<(long, long)>();
        Path(index, 0, viewSize, ranges);
        return ranges;
    }

    private static void Path(long m, long start, long end, List<(long, long)> ranges)
    {
        var n = end - start;
        if (n <= 1) return;
        var k = SplitPoint(n);
        if (m < k)
        {
            Path(m, start, start + k, ranges);
            ranges.Add((start + k, end));
        }
        else
        {
            Path(m - k, start + k, end, ranges);
            ranges.Add((start, start + k));
        }
    }

    /// <summary>Subtree ranges of PROOF(from, to), in proof order (empty when from is 0 or from == to).</summary>
    public static List<(long Start, long End)> ConsistencyRanges(long from, long to)
    {
        if (from < 0 || from > to) throw new ArgumentOutOfRangeException(nameof(from));
        var ranges = new List<(long, long)>();
        if (from == 0 || from == to) return ranges;
        SubProof(from, 0, to, true, ranges);
        return ranges;
    }

    private static void SubProof(long m, long start, long end, bool b, List<(long, long)> ranges)
    {
        var n = end - start;
        if (m == n)
        {
            if (!b) ranges.Add((start, end));
            return;
        }
        var k = SplitPoint(n);
        if (m <= k)
        {
            SubProof(m, start, start + k, b, ranges);
            ranges.Add((start + k, end));
        }
        else
        {
            SubProof(m - k, start + k, end, false, ranges);
            ranges.Add((start, start + k));
        }
    }

    public static List<byte[]> ResolveRanges(
        IEnumerable<(long Start, long End)> ranges, long storedLeaves, byte[]? extraLeaf, IReadOnlyDictionary<KtNodeCoord, byte[]> nodes) =>
        ranges.Select(r => RangeHash(r.Start, r.End, storedLeaves, extraLeaf, nodes)).ToList();
}
