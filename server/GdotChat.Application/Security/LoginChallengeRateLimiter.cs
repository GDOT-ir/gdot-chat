using System.Collections.Concurrent;

namespace GdotChat.Application.Security;

public interface ILoginChallengeRateLimiter
{
    /// <summary>Per-deviceId budget for unauthenticated challenge requests (the per-IP limit is the ASP.NET "auth-login" policy).</summary>
    bool TryAcquire(Guid deviceId);
}

public sealed class LoginChallengeRateLimiter : ILoginChallengeRateLimiter
{
    private static readonly TimeSpan Window = TimeSpan.FromMinutes(15);
    private readonly int _max;
    private readonly ConcurrentDictionary<Guid, (DateTimeOffset Started, int Count)> _windows = new();

    public LoginChallengeRateLimiter(int maxPerWindow = 30) => _max = maxPerWindow;

    public bool TryAcquire(Guid deviceId)
    {
        var now = DateTimeOffset.UtcNow;
        var c = _windows.AddOrUpdate(
            deviceId,
            _ => (now, 1),
            (_, e) => now - e.Started > Window ? (now, 1) : (e.Started, e.Count + 1));
        return c.Count <= _max;
    }
}
