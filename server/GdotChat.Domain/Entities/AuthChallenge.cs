namespace GdotChat.Domain.Entities;

/// <summary>
/// One login challenge (Phase 1 step 6, SEC-08). Single use, short-lived. Only the SHA-256 of the
/// nonce is stored. No FK to devices: a challenge is issued for any deviceId so the endpoint does
/// not reveal which devices exist.
/// </summary>
public class AuthChallenge
{
    public Guid Id { get; set; }
    public Guid DeviceId { get; set; }
    public byte[] NonceHash { get; set; } = null!;
    public DateTimeOffset IssuedAt { get; set; }
    public DateTimeOffset ExpiresAt { get; set; }
    public DateTimeOffset? ConsumedAt { get; set; }
}
