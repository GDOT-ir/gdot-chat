using System.Security.Cryptography;

namespace GdotChat.Application.Transparency;

/// <summary>
/// RFC 9162 §2.1 Merkle tree over leaf hashes: leaf = SHA-256(0x00 || data),
/// node = SHA-256(0x01 || left || right), empty tree = SHA-256(""). Mirrors <c>lib/identity/merkle.ts</c>.
/// Proof generation is O(n) over the full leaf list (fine for the minimal log; see the step 5 notes).
/// </summary>
public static class MerkleTree
{
    public static byte[] LeafHash(ReadOnlySpan<byte> data)
    {
        var buf = new byte[data.Length + 1];
        buf[0] = 0x00;
        data.CopyTo(buf.AsSpan(1));
        return SHA256.HashData(buf);
    }

    public static byte[] NodeHash(ReadOnlySpan<byte> left, ReadOnlySpan<byte> right)
    {
        var buf = new byte[1 + left.Length + right.Length];
        buf[0] = 0x01;
        left.CopyTo(buf.AsSpan(1));
        right.CopyTo(buf.AsSpan(1 + left.Length));
        return SHA256.HashData(buf);
    }

    public static byte[] EmptyRoot() => SHA256.HashData(ReadOnlySpan<byte>.Empty);

    /// <summary>Largest power of two strictly smaller than n (n ≥ 2).</summary>
    internal static int SplitPoint(int n)
    {
        var k = 1;
        while (k << 1 < n) k <<= 1;
        return k;
    }

    /// <summary>MTH(D[0:n]) for the given leaf hashes.</summary>
    public static byte[] Root(IReadOnlyList<byte[]> leaves) => Root(leaves, 0, leaves.Count);

    private static byte[] Root(IReadOnlyList<byte[]> leaves, int start, int end)
    {
        var n = end - start;
        if (n == 0) return EmptyRoot();
        if (n == 1) return leaves[start];
        var k = SplitPoint(n);
        return NodeHash(Root(leaves, start, start + k), Root(leaves, start + k, end));
    }

    /// <summary>PATH(m, D[0:n]) — audit path for leaf <paramref name="index"/> in the first <paramref name="treeSize"/> leaves.</summary>
    public static List<byte[]> InclusionProof(IReadOnlyList<byte[]> leaves, int index, int treeSize)
    {
        if (treeSize > leaves.Count || index < 0 || index >= treeSize)
            throw new ArgumentOutOfRangeException(nameof(index));
        var proof = new List<byte[]>();
        Path(leaves, index, 0, treeSize, proof);
        return proof;
    }

    private static void Path(IReadOnlyList<byte[]> leaves, int m, int start, int end, List<byte[]> proof)
    {
        var n = end - start;
        if (n <= 1) return;
        var k = SplitPoint(n);
        if (m < k)
        {
            Path(leaves, m, start, start + k, proof);
            proof.Add(Root(leaves, start + k, end));
        }
        else
        {
            Path(leaves, m - k, start + k, end, proof);
            proof.Add(Root(leaves, start, start + k));
        }
    }

    /// <summary>PROOF(m, D[0:n]) — consistency proof from size m to size n (empty when m is 0 or m == n).</summary>
    public static List<byte[]> ConsistencyProof(IReadOnlyList<byte[]> leaves, int m, int n)
    {
        if (n > leaves.Count || m < 0 || m > n)
            throw new ArgumentOutOfRangeException(nameof(m));
        var proof = new List<byte[]>();
        if (m == 0 || m == n) return proof;
        SubProof(leaves, m, 0, n, true, proof);
        return proof;
    }

    private static void SubProof(IReadOnlyList<byte[]> leaves, int m, int start, int end, bool b, List<byte[]> proof)
    {
        var n = end - start;
        if (m == n)
        {
            if (!b) proof.Add(Root(leaves, start, end));
            return;
        }
        var k = SplitPoint(n);
        if (m <= k)
        {
            SubProof(leaves, m, start, start + k, b, proof);
            proof.Add(Root(leaves, start + k, end));
        }
        else
        {
            SubProof(leaves, m - k, start + k, end, false, proof);
            proof.Add(Root(leaves, start, start + k));
        }
    }

    /// <summary>RFC 9162 §2.1.3.2.</summary>
    public static bool VerifyInclusion(long index, long treeSize, byte[] leafHash, IReadOnlyList<byte[]> proof, byte[] root)
    {
        if (index < 0 || index >= treeSize) return false;
        long fn = index, sn = treeSize - 1;
        var r = leafHash;
        foreach (var p in proof)
        {
            if (sn == 0) return false;
            if ((fn & 1) == 1 || fn == sn)
            {
                r = NodeHash(p, r);
                if ((fn & 1) == 0)
                    while ((fn & 1) == 0 && fn != 0) { fn >>= 1; sn >>= 1; }
            }
            else
            {
                r = NodeHash(r, p);
            }
            fn >>= 1;
            sn >>= 1;
        }
        return sn == 0 && r.AsSpan().SequenceEqual(root);
    }

    /// <summary>RFC 9162 §2.1.4.2 (m == n needs an empty proof and equal roots; m == 0 is always consistent).</summary>
    public static bool VerifyConsistency(long m, long n, byte[] rootM, byte[] rootN, IReadOnlyList<byte[]> proof)
    {
        if (m < 0 || m > n) return false;
        if (m == n) return proof.Count == 0 && rootM.AsSpan().SequenceEqual(rootN);
        if (m == 0) return proof.Count == 0;
        if (proof.Count == 0) return false;

        var path = new List<byte[]>(proof.Count + 1);
        if ((m & (m - 1)) == 0) path.Add(rootM);
        path.AddRange(proof);

        long fn = m - 1, sn = n - 1;
        while ((fn & 1) == 1) { fn >>= 1; sn >>= 1; }
        var fr = path[0];
        var sr = path[0];
        for (var i = 1; i < path.Count; i++)
        {
            var c = path[i];
            if (sn == 0) return false;
            if ((fn & 1) == 1 || fn == sn)
            {
                fr = NodeHash(c, fr);
                sr = NodeHash(c, sr);
                if ((fn & 1) == 0)
                    while ((fn & 1) == 0 && fn != 0) { fn >>= 1; sn >>= 1; }
            }
            else
            {
                sr = NodeHash(sr, c);
            }
            fn >>= 1;
            sn >>= 1;
        }
        return sn == 0 && fr.AsSpan().SequenceEqual(rootM) && sr.AsSpan().SequenceEqual(rootN);
    }
}
