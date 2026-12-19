namespace GdotChat.Domain.Entities;

/// <summary>
/// Round 9: runtime state and health tracking for an allow-listed federated peer server.
/// </summary>
public class FederatedPeer
{
    public string Domain { get; set; } = null!;
    public string? ServerId { get; set; }
    public bool Enabled { get; set; } = true;
    /// <summary>"closed" | "open" | "half_open"</summary>
    public string CircuitState { get; set; } = "closed";
    public int ConsecutiveFailures { get; set; }
    public DateTimeOffset? CircuitOpenedUntil { get; set; }
    public DateTimeOffset? LastSuccessAt { get; set; }
    public string? LastError { get; set; }
    public DateTimeOffset UpdatedAt { get; set; }
}
