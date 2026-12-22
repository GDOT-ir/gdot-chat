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
    /// <summary>Round 6: SHA-256("gdot/delivery-key/v1" || 16-byte key) for contacts-only sealed delivery.</summary>
    public byte[]? DeliveryAccessKeyHash { get; set; }
    /// <summary>Round 6: when true, anonymous sealed sends are accepted without a delivery access key.</summary>
    public bool AllowUnidentifiedFromAnyone { get; set; }
    /// <summary>Round 6: advertises that this device can open gdot/sealed-sender/v1 envelopes.</summary>
    public bool SealedSenderSupported { get; set; }
    /// <summary>PERF-04: optional content-free wake-up push token (FCM/APNs), persisted across restarts and nodes.</summary>
    public string? PushToken { get; set; }
    /// <summary>FEAT-04: push transport platform ("fcm" or "apns").</summary>
    public string? PushPlatform { get; set; }
    public DateTimeOffset? PushTokenUpdatedAt { get; set; }
    /// <summary>P2-07: last app version this device reported in X-Gdot-Client (own-device view only).</summary>
    public string? AppVersion { get; set; }
    public ICollection<SignedPreKey> SignedPreKeys { get; set; } = [];
    public ICollection<OneTimePreKey> OneTimePreKeys { get; set; } = [];
    public ICollection<KyberPreKey> KyberPreKeys { get; set; } = [];
    public ICollection<RefreshToken> RefreshTokens { get; set; } = [];
}
