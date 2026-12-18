namespace GdotChat.Domain.Entities;

public class KyberPreKey
{
    public Guid Id { get; set; }
    public Guid DeviceId { get; set; }
    public Device Device { get; set; } = null!;
    public int KeyId { get; set; }
    public byte[] PublicKey { get; set; } = null!;
    public byte[] Signature { get; set; } = null!;
    public bool IsLastResort { get; set; }
    public bool IsConsumed { get; set; }
    public DateTimeOffset CreatedAt { get; set; }
    public DateTimeOffset? ConsumedAt { get; set; }
}
