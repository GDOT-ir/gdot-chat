namespace GdotChat.Domain.Entities;

public class ChatGroup
{
    public Guid Id { get; set; }
    /// <summary>Opaque client-encrypted metadata (name/avatar). Server never interprets.</summary>
    public byte[]? EncryptedMetadata { get; set; }
    public Guid CreatedByUserId { get; set; }
    public User CreatedByUser { get; set; } = null!;
    public DateTimeOffset CreatedAt { get; set; }
    /// <summary>Bumped on each successful group send; drives list sort order.</summary>
    public DateTimeOffset LastActivityAt { get; set; }
    /// <summary>Round 6: optional SHA-256("gdot/delivery-key/v1" || key) for sealed group sends.</summary>
    public byte[]? DeliveryAccessKeyHash { get; set; }
    public ICollection<GroupMember> Members { get; set; } = new List<GroupMember>();
}
