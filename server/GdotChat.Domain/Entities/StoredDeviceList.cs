namespace GdotChat.Domain.Entities;

/// <summary>
/// One accepted version of an account's signed device list. Append-only: the code never updates
/// or deletes rows and a database trigger rejects UPDATE/DELETE (migration IdentityHierarchy).
/// </summary>
public class StoredDeviceList
{
    public Guid Id { get; set; }
    public Guid UserId { get; set; }
    public long Version { get; set; }
    /// <summary>listHash of the previous version (32 zero bytes for v1).</summary>
    public byte[] PrevHash { get; set; } = null!;
    /// <summary>SHA-256("gdot/dl/v1" || body).</summary>
    public byte[] ListHash { get; set; } = null!;
    /// <summary>Canonical list body exactly as signed.</summary>
    public byte[] Body { get; set; } = null!;
    /// <summary>1 MIK, 2 DSK, 3 DSK2 (wire codes).</summary>
    public short SignerKind { get; set; }
    /// <summary>The complete signed envelope (body, signer ids and signatures) as submitted.</summary>
    public byte[] SignedEnvelope { get; set; } = null!;
    /// <summary>issuedAt from the list (Unix ms), checked against the server clock on submission.</summary>
    public long IssuedAtMs { get; set; }
    public DateTimeOffset CreatedAt { get; set; }
}
