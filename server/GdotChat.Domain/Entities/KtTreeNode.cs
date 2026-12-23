namespace GdotChat.Domain.Entities;

/// <summary>
/// PERF-11: persisted complete internal Merkle subtree of the key-transparency log.
/// A node at (<see cref="Level"/>, <see cref="NodeIndex"/>) with Level &gt;= 1 is the RFC 9162 Merkle
/// tree hash of leaves [NodeIndex * 2^Level, (NodeIndex + 1) * 2^Level - 1]. Because the log is
/// append-only, a complete subtree never changes once written. Level 0 (single leaves) lives in
/// <see cref="KtLeaf"/>. Append-only (trigger).
/// </summary>
public class KtTreeNode
{
    /// <summary>Subtree height: 1 = two leaves, 2 = four leaves, …</summary>
    public int Level { get; set; }

    /// <summary>Index of this subtree among the subtrees of the same level (0-based, left to right).</summary>
    public long NodeIndex { get; set; }

    /// <summary>32-byte RFC 9162 subtree hash.</summary>
    public byte[] Hash { get; set; } = null!;
}
