namespace GdotChat.Domain.Entities;

/// <summary>Signed tree head after each append (Ed25519 with the KT key). Append-only (trigger).</summary>
public class KtTreeHead
{
    public long TreeSize { get; set; }
    public byte[] RootHash { get; set; } = null!;
    public long IssuedAtMs { get; set; }
    public byte[] Signature { get; set; } = null!;
}
