namespace GdotChat.Domain.Entities;

public class User
{
    public Guid Id { get; set; }
    public string Username { get; set; } = null!;
    public DateTimeOffset CreatedAt { get; set; }
    /// <summary>Ed25519 Master Identity Key (32 bytes) from device list v1; never changes while active. Null for legacy or deleted accounts.</summary>
    public byte[]? MasterIdentityKey { get; set; }
    /// <summary>Ed25519 User-Signing Key (32 bytes) from the current device list. Null for legacy or deleted accounts.</summary>
    public byte[]? UserSigningKey { get; set; }
    /// <summary>Version of the newest accepted device list (0 = legacy or deleted account).</summary>
    public long CurrentDeviceListVersion { get; set; }
    /// <summary>SEC-22: true once the account has been permanently deleted (tombstoned to preserve KT/FK integrity and reserve the username).</summary>
    public bool IsDeleted { get; set; }
    /// <summary>SEC-22: UTC timestamp when the account was permanently deleted.</summary>
    public DateTimeOffset? DeletedAt { get; set; }
    public ICollection<Device> Devices { get; set; } = [];
}
