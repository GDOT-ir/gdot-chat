namespace GdotChat.Domain.Entities;

/// <summary>
/// Key-transparency log leaf (Phase 1 step 5): one per accepted device-list version.
/// LeafIndex is dense (0, 1, 2, …), assigned under a transaction-scoped advisory lock — not an
/// identity column, because a rolled-back identity value would leave a hole in the Merkle tree.
/// Append-only (trigger).
/// </summary>
public class KtLeaf
{
    public long LeafIndex { get; set; }
    public Guid UserId { get; set; }
    public long ListVersion { get; set; }
    public byte[] ListHash { get; set; } = null!;
    public long IssuedAtMs { get; set; }
    /// <summary>RFC 9162 leaf hash: SHA-256(0x00 || leaf data).</summary>
    public byte[] LeafHash { get; set; } = null!;
    public DateTimeOffset CreatedAt { get; set; }
}
