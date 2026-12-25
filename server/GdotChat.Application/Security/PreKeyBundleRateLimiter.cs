namespace GdotChat.Application.Security;

/// <summary>
/// Fixed-window rate limits for pre-key bundle fetches: per caller and per target device.
/// Limits are configurable via <see cref="GdotChat.Application.Options.RateLimitOptions"/>.
/// Implemented as bounded partitioned limiters in Infrastructure (SEC-33).
/// </summary>
public interface IPreKeyBundleRateLimiter
{
    bool TryAcquire(string callerUserId, Guid targetUserId, Guid targetDeviceId, out TimeSpan retryAfter);
    bool TryAcquireTarget(Guid targetUserId, Guid targetDeviceId, out TimeSpan retryAfter);
}
