using System.Security.Cryptography;
using GdotChat.Application.Transparency;

namespace GdotChat.Tests.Transparency;

/// <summary>
/// Property tests of the RFC 9162 Merkle code against an independent reference: a bottom-up
/// level-by-level tree (odd last node promoted) for roots, and the RFC's literal slice-based
/// PATH / PROOF definitions for proofs.
/// </summary>
public sealed class MerkleTreeTests
{
    private static List<byte[]> RandomLeaves(Random rng, int n) =>
        Enumerable.Range(0, n).Select(_ =>
        {
            var data = new byte[rng.Next(8, 40)]; // ≥ 8 random bytes: distinct leaves
            rng.NextBytes(data);
            return MerkleTree.LeafHash(data);
        }).ToList();

    // ---------- reference ----------
    private static byte[] RefRootBottomUp(List<byte[]> leaves)
    {
        if (leaves.Count == 0) return SHA256.HashData([]);
        var level = leaves;
        while (level.Count > 1)
        {
            var next = new List<byte[]>();
            for (var i = 0; i < level.Count; i += 2)
                next.Add(i + 1 < level.Count ? MerkleTree.NodeHash(level[i], level[i + 1]) : level[i]);
            level = next;
        }
        return level[0];
    }

    private static int K(int n) { var k = 1; while (k * 2 < n) k *= 2; return k; }

    private static byte[] RefMth(List<byte[]> d) => d.Count switch
    {
        0 => SHA256.HashData([]),
        1 => d[0],
        _ => MerkleTree.NodeHash(RefMth(d.GetRange(0, K(d.Count))), RefMth(d.GetRange(K(d.Count), d.Count - K(d.Count)))),
    };

    private static List<byte[]> RefPath(int m, List<byte[]> d)
    {
        if (d.Count <= 1) return [];
        var k = K(d.Count);
        return m < k
            ? [.. RefPath(m, d.GetRange(0, k)), RefMth(d.GetRange(k, d.Count - k))]
            : [.. RefPath(m - k, d.GetRange(k, d.Count - k)), RefMth(d.GetRange(0, k))];
    }

    private static List<byte[]> RefSubproof(int m, List<byte[]> d, bool b)
    {
        var n = d.Count;
        if (m == n) return b ? [] : [RefMth(d)];
        var k = K(n);
        return m <= k
            ? [.. RefSubproof(m, d.GetRange(0, k), b), RefMth(d.GetRange(k, n - k))]
            : [.. RefSubproof(m - k, d.GetRange(k, n - k), false), RefMth(d.GetRange(0, k))];
    }

    private static void AssertSame(List<byte[]> a, List<byte[]> b)
    {
        Assert.Equal(a.Count, b.Count);
        for (var i = 0; i < a.Count; i++) Assert.Equal(a[i], b[i]);
    }

    [Fact]
    public void HashingIsDomainSeparated_Rfc9162()
    {
        Assert.Equal(SHA256.HashData([0x00, 0xAB]), MerkleTree.LeafHash([0xAB]));
        var l = new byte[32]; var r = Enumerable.Repeat((byte)1, 32).ToArray();
        Assert.Equal(SHA256.HashData([0x01, .. l, .. r]), MerkleTree.NodeHash(l, r));
        Assert.Equal(SHA256.HashData([]), MerkleTree.Root([]));
    }

    [Fact]
    public void Root_MatchesReference_ForEverySizeUpTo130()
    {
        var rng = new Random(9162);
        for (var n = 0; n <= 130; n++)
        {
            var leaves = RandomLeaves(rng, n);
            var root = MerkleTree.Root(leaves);
            Assert.Equal(RefRootBottomUp(leaves), root);
            Assert.Equal(RefMth(leaves), root);
        }
    }

    [Fact]
    public void InclusionProofs_MatchReference_Verify_AndRejectTampering()
    {
        var rng = new Random(1);
        for (var n = 1; n <= 70; n++)
        {
            var leaves = RandomLeaves(rng, n);
            var root = MerkleTree.Root(leaves);
            for (var i = 0; i < n; i++)
            {
                var proof = MerkleTree.InclusionProof(leaves, i, n);
                AssertSame(RefPath(i, leaves), proof);
                Assert.True(MerkleTree.VerifyInclusion(i, n, leaves[i], proof, root));
                // wrong leaf, wrong index, wrong size, wrong root, tampered/shortened proof
                Assert.False(MerkleTree.VerifyInclusion(i, n, MerkleTree.LeafHash([7, 7]), proof, root), $"wrong leaf n={n} i={i}");
                if (n > 1)
                {
                    Assert.False(MerkleTree.VerifyInclusion((i + 1) % n, n, leaves[i], proof, root), $"wrong index n={n} i={i}");
                    var bad = proof.Select(p => (byte[])p.Clone()).ToList();
                    bad[rng.Next(bad.Count)][0] ^= 1;
                    Assert.False(MerkleTree.VerifyInclusion(i, n, leaves[i], bad, root), $"tampered n={n} i={i}");
                    Assert.False(MerkleTree.VerifyInclusion(i, n, leaves[i], proof.Take(proof.Count - 1).ToList(), root), $"short n={n} i={i}");
                }
                Assert.False(MerkleTree.VerifyInclusion(n, n, leaves[i], proof, root));
            }
        }
    }

    [Fact]
    public void ConsistencyProofs_MatchReference_Verify_AndRejectForks()
    {
        var rng = new Random(2);
        for (var n = 1; n <= 50; n++)
        {
            var leaves = RandomLeaves(rng, n);
            var rootN = MerkleTree.Root(leaves);
            for (var m = 0; m <= n; m++)
            {
                var rootM = MerkleTree.Root(leaves.GetRange(0, m));
                var proof = MerkleTree.ConsistencyProof(leaves, m, n);
                if (m > 0 && m < n) AssertSame(RefSubproof(m, leaves, true), proof);
                else Assert.Empty(proof);
                Assert.True(MerkleTree.VerifyConsistency(m, n, rootM, rootN, proof));
                if (m > 0 && m < n)
                {
                    // A forked old tree (one different leaf) must not be consistent with the new one.
                    var forked = leaves.GetRange(0, m).ToList();
                    forked[rng.Next(m)] = MerkleTree.LeafHash([9, 9, 9]);
                    Assert.False(MerkleTree.VerifyConsistency(m, n, MerkleTree.Root(forked), rootN, proof));
                    Assert.False(MerkleTree.VerifyConsistency(m, n, rootM, MerkleTree.LeafHash([1]), proof));
                    var bad = proof.Select(p => (byte[])p.Clone()).ToList();
                    bad[rng.Next(bad.Count)][5] ^= 1;
                    Assert.False(MerkleTree.VerifyConsistency(m, n, rootM, rootN, bad));
                    Assert.False(MerkleTree.VerifyConsistency(m, n, rootM, rootN, []));
                }
            }
            // Same size, different root = fork.
            Assert.False(MerkleTree.VerifyConsistency(n, n, rootN, MerkleTree.LeafHash([3]), []));
        }
    }
}
