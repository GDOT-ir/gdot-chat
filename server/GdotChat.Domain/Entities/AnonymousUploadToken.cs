namespace GdotChat.Domain.Entities;

/// <summary>
/// Round 6: one-time upload token for anonymous attachment creation.
/// Deliberately stores NO sender user/device columns so uploaders cannot be correlated.
/// </summary>
public class AnonymousUploadToken
{
    public Guid Id { get; set; }
    /// <summary>SHA-256("gdot/upload-token/v1" || 32-byte raw token).</summary>
    public byte[] TokenHash { get; set; } = null!;
    public Guid? RecipientUserId { get; set; }
    public Guid? GroupId { get; set; }
    public long MaxSizeBytes { get; set; }
    public DateTimeOffset CreatedAt { get; set; }
    public DateTimeOffset ExpiresAt { get; set; }
    public DateTimeOffset? UsedAt { get; set; }
}
