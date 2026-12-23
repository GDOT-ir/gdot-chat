namespace GdotChat.Domain.Entities;

/// <summary>
/// D-04 Option A+: replay-deduplication table for destination-encrypted S2S relay envelopes.
/// Tracks only the opaque <see cref="RelayId"/> and expiry window (never origin or payload).
/// </summary>
public class RelaySeenEntry
{
    public Guid RelayId { get; set; }
    public DateTimeOffset SeenAtUtc { get; set; }
    public DateTimeOffset ExpiresAtUtc { get; set; }
}
