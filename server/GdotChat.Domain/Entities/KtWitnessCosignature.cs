namespace GdotChat.Domain.Entities;

/// <summary>
/// Round 6 Part 6b: Ed25519 cosignature (gdot/kt-witness/v1) from a configured independent
/// witness over a specific signed tree head.
/// </summary>
public class KtWitnessCosignature
{
    public long TreeSize { get; set; }
    public string WitnessId { get; set; } = null!;
    public byte[] RootHash { get; set; } = null!;
    public long SthIssuedAtMs { get; set; }
    public long CosignedAtMs { get; set; }
    public byte[] Signature { get; set; } = null!;
}
