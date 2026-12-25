namespace GdotChat.Application.Security;

/// <summary>
/// Per (callerDevice, targetDevice) fixed-window limiter to prevent session-reset loops/abuse.
/// Implemented as a bounded partitioned limiter in Infrastructure (SEC-33).
/// </summary>
public interface ISessionResetRateLimiter
{
    bool TryAcquire(Guid callerDeviceId, Guid targetDeviceId, out TimeSpan retryAfter);
}
