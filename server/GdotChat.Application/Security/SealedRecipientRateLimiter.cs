namespace GdotChat.Application.Security;

/// <summary>
/// Round 6: fixed-window rate limiter keyed ONLY by recipient device id.
/// Protects a single inbox from flooding on anonymous sealed endpoints without storing sender data.
/// Implemented as a bounded partitioned limiter in Infrastructure (SEC-33).
/// </summary>
public interface ISealedRecipientRateLimiter
{
    bool TryAcquire(Guid recipientDeviceId, out TimeSpan retryAfter);
}
