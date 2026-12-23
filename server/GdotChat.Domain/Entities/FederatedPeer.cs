namespace GdotChat.Domain.Entities;

/// <summary>
/// Round 9: runtime state and health tracking for an allow-listed federated peer server.
/// </summary>
public class FederatedPeer
{
    public string Domain { get; set; } = null!;
    public string? ServerId { get; set; }
    public bool Enabled { get; set; } = true;
    /// <summary>D-04: opt-in permission for this peer to participate in S2S mesh relay transit and route gossip.</summary>
    public bool AllowRelayTransit { get; set; } = false;
    /// <summary>D-04: pinned base64-encoded 32-byte X25519 relay encryption public key for destination-encrypted envelopes.</summary>
    public string? RelayEncryptionPublicKey { get; set; }
    /// <summary>"closed" | "open" | "half_open"</summary>
    public string CircuitState { get; set; } = "closed";
    public int ConsecutiveFailures { get; set; }
    public DateTimeOffset? CircuitOpenedUntil { get; set; }
    public DateTimeOffset? LastSuccessAt { get; set; }
    public string? LastError { get; set; }
    public DateTimeOffset UpdatedAt { get; set; }
}
