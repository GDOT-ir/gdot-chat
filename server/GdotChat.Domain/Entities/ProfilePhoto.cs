namespace GdotChat.Domain.Entities;

/// <summary>
/// Encrypted profile photo blob owned by a user (at most one active blob per user).
/// The server stores only ciphertext bytes in object storage; the profile key never leaves client devices.
/// </summary>
public class ProfilePhoto
{
    /// <summary>Client-chosen random UUID bound into AES-256-GCM nonce v2 and AAD.</summary>
    public Guid Id { get; set; }

    public Guid UserId { get; set; }

    public Guid UploadedByDeviceId { get; set; }

    /// <summary>Exact stored ciphertext size in bytes (noncePrefix + ciphertext + GCM tag).</summary>
    public long SizeBytes { get; set; }

    /// <summary>
    /// SHA-256 hash (32 bytes) of the client-generated random 32-byte capability token.
    /// Verified in constant time on anonymous GET /v1/profile-photos/{blobId}/anonymous.
    /// </summary>
    public byte[]? DownloadTokenHash { get; set; }

    public DateTimeOffset CreatedAt { get; set; }

    public DateTimeOffset UpdatedAt { get; set; }
}
