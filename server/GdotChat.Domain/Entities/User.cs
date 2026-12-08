namespace GdotChat.Domain.Entities;

public class User
{
    public Guid Id { get; set; }
    public string Username { get; set; } = null!;
    public DateTimeOffset CreatedAt { get; set; }
    /// <summary>Ed25519 Master Identity Key (32 bytes) from device list v1; never changes. Null for legacy accounts.</summary>
    public byte[]? MasterIdentityKey { get; set; }
    /// <summary>Ed25519 User-Signing Key (32 bytes) from the current device list. Null for legacy accounts.</summary>
    public byte[]? UserSigningKey { get; set; }
    /// <summary>Version of the newest accepted device list (0 = legacy account without one).</summary>
    public long CurrentDeviceListVersion { get; set; }
    public ICollection<Device> Devices { get; set; } = [];
}
