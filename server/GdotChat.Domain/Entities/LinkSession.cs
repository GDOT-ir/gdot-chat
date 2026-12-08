namespace GdotChat.Domain.Entities;

/// <summary>
/// QR device linking (Phase 1 step 8). The NEW device opens a session with its public keys and
/// shows a QR (linkId, secret, ephemeral key, key fingerprint). An ACTIVE device of the account
/// scans it, checks the fingerprint, signs the next device list (pending 48 h by DSK, instant by
/// MIK, or instant by two devices = co-sign draft) and leaves an encrypted approval for the new
/// device. Only the SHA-256 of the secret is stored. Single use, short-lived.
/// </summary>
public class LinkSession
{
    public Guid Id { get; set; }
    public byte[] SecretHash { get; set; } = null!;
    public Guid NewDeviceId { get; set; }
    public int RegistrationId { get; set; }
    public byte[] IdentityKey { get; set; } = null!;
    public byte[] DskPublic { get; set; } = null!;
    public byte HardwareLevel { get; set; }
    public byte[] EphemeralPublic { get; set; } = null!;
    /// <summary>JSON DeviceBundleDto (signed prekey + one-time prekeys) for when the list is accepted.</summary>
    public string BundleJson { get; set; } = null!;
    public DateTimeOffset CreatedAt { get; set; }
    /// <summary>Approve / co-sign deadline.</summary>
    public DateTimeOffset ExpiresAt { get; set; }

    /// <summary>Co-sign (two devices = instant): the first device's DSK2 draft (one signature).</summary>
    public byte[]? CosignDraft { get; set; }
    public Guid? CosignFirstDeviceId { get; set; }
    public Guid? CosignUserId { get; set; }

    public Guid? ApprovedUserId { get; set; }
    public DateTimeOffset? ApprovedAt { get; set; }
    public byte[]? ApprovalCiphertext { get; set; }
    /// <summary>The new device fetched its approval (no second read).</summary>
    public DateTimeOffset? ConsumedAt { get; set; }
}
