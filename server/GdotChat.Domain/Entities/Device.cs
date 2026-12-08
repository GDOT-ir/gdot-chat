using GdotChat.Domain.Enums;

namespace GdotChat.Domain.Entities;

public class Device
{
    public Guid Id { get; set; }
    public Guid UserId { get; set; }
    public User User { get; set; } = null!;
    /// <summary>Legacy display name. MIK devices keep their name encrypted inside the device list.</summary>
    public string Name { get; set; } = null!;
    public int RegistrationId { get; set; }
    public byte[] IdentityKeyPublic { get; set; } = null!;
    public DateTimeOffset CreatedAt { get; set; }
    public DateTimeOffset LastSeenAt { get; set; }
    /// <summary>P-256 device-signing key, 65-byte uncompressed SEC1. Null for legacy devices.</summary>
    public byte[]? DskPublic { get; set; }
    public DeviceHardwareLevel? HardwareLevel { get; set; }
    public DeviceState State { get; set; } = DeviceState.Active;
    public DateTimeOffset? ActivatesAt { get; set; }
    /// <summary>Device-list version that added this device. Null for legacy devices.</summary>
    public long? AddedInVersion { get; set; }
    public ICollection<SignedPreKey> SignedPreKeys { get; set; } = [];
    public ICollection<OneTimePreKey> OneTimePreKeys { get; set; } = [];
    public ICollection<RefreshToken> RefreshTokens { get; set; } = [];
}
