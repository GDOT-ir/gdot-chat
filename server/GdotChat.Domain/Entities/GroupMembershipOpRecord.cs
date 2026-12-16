namespace GdotChat.Domain.Entities;

/// <summary>One signed membership statement. Epoch 1 is the genesis; later epochs chain by hash.</summary>
public class GroupMembershipOpRecord
{
    public Guid Id { get; set; }
    public Guid GroupId { get; set; }
    public ChatGroup Group { get; set; } = null!;
    public int Epoch { get; set; }
    public byte[] Body { get; set; } = null!;
    public byte[] Signature { get; set; } = null!;
    public Guid SignerUserId { get; set; }
    public Guid SignerDeviceId { get; set; }
    public DateTimeOffset CreatedAt { get; set; }
}
