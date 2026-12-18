namespace GdotChat.Domain.Entities;

public class MessageEnvelope
{
    public Guid Id { get; set; }
    /// <summary>Null for sealed-sender envelopes (Round 6).</summary>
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
    public DateTimeOffset CreatedAt { get; set; }
    public DateTimeOffset ExpiresAt { get; set; }
    public DateTimeOffset? DeliveredAt { get; set; }
}
