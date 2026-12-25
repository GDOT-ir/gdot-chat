namespace GdotChat.Application.Security;

/// <summary>
/// Per-deviceId budget for unauthenticated challenge requests (the per-IP limit is the ASP.NET
/// Core "auth-login" policy). Implemented as a bounded partitioned limiter in Infrastructure (SEC-33).
/// </summary>
public interface ILoginChallengeRateLimiter
{
    bool TryAcquire(Guid deviceId, out TimeSpan retryAfter);
}
