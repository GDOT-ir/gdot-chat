namespace GdotChat.Domain.Entities;

public class MessageEnvelope
{
    public Guid Id { get; set; }
    /// <summary>Null for sealed-sender envelopes (Round 6) or federated envelopes without local sender device FK.</summary>
    public Guid? SenderDeviceId { get; set; }
    public Device? SenderDevice { get; set; }
    public Guid RecipientDeviceId { get; set; }
    public Device RecipientDevice { get; set; } = null!;
    public int MessageType { get; set; }
    /// <summary>True when delivered via anonymous sealed-sender endpoints (outer MessageType is 0).</summary>
    public bool Sealed { get; set; }
    /// <summary>Non-null for group Sender-Key envelopes (MessageType 4 or sealed group).</summary>
    public Guid? GroupId { get; set; }
    public ChatGroup? Group { get; set; }
    public byte[] Ciphertext { get; set; } = null!;
    /// <summary>
    /// Round 9: nullable origin server domain for identified S2S federated envelopes.
    /// Null for local and sealed-sender envelopes.
    /// </summary>
    public string? OriginServerDomain { get; set; }
    /// <summary>
    /// Round 9: optional S2S idempotency key for deduplicating retried federated deliveries.
    /// </summary>
    public string? IdempotencyKey { get; set; }
    public DateTimeOffset CreatedAt { get; set; }
    public DateTimeOffset ExpiresAt { get; set; }
    public DateTimeOffset? DeliveredAt { get; set; }
}
