using GdotChat.Application.Options;
using GdotChat.Application.Security;
using Microsoft.Extensions.Options;

namespace GdotChat.Infrastructure.Security;

internal static class BoundedLimiterOptionsHelper
{
    public static int MaxPartitions(RateLimitOptions options) =>
        Math.Max(1, options.LimiterMaxPartitions);

    public static TimeSpan IdleTimeout(RateLimitOptions options, TimeSpan window) =>
        options.LimiterIdleTimeoutSeconds > 0
            ? TimeSpan.FromSeconds(options.LimiterIdleTimeoutSeconds)
            : window;
}

/// <summary>
/// SEC-33: bounded partitioned limiter for pre-key bundle fetches (per caller + per target device).
/// On <c>UsersController.GetPreKeyBundleAsync</c>, caller limiting runs via the ASP.NET Core
/// <c>"prekey-fetch"</c> policy and target limiting runs via <see cref="TryAcquireTarget"/>
/// after confirming the target user/device exists and is deliverable.
/// Process-local per server instance (distributed Redis-backed limiter is future work).
/// </summary>
public sealed class PartitionedPreKeyBundleRateLimiter : IPreKeyBundleRateLimiter, IDisposable
{
    private readonly BoundedPartitionedRateLimiter<string> _callerLimiter;
    private readonly BoundedPartitionedRateLimiter<string> _targetLimiter;

    public PartitionedPreKeyBundleRateLimiter(
        IOptions<RateLimitOptions> options,
        TimeProvider? timeProvider = null)
    {
        var opts = options.Value;
        var maxPartitions = BoundedLimiterOptionsHelper.MaxPartitions(opts);
        var callerWindow = TimeSpan.FromSeconds(Math.Max(1, opts.PreKeyFetchCallerWindowSeconds));
        var targetWindow = TimeSpan.FromSeconds(Math.Max(1, opts.PreKeyFetchTargetWindowSeconds));

        _callerLimiter = new BoundedPartitionedRateLimiter<string>(
            permitLimit: opts.PreKeyFetchCallerPermitLimit,
            window: callerWindow,
            maxPartitions: maxPartitions,
            idleTimeout: BoundedLimiterOptionsHelper.IdleTimeout(opts, callerWindow),
            timeProvider: timeProvider,
            comparer: StringComparer.Ordinal);

        _targetLimiter = new BoundedPartitionedRateLimiter<string>(
            permitLimit: opts.PreKeyFetchTargetPermitLimit,
            window: targetWindow,
            maxPartitions: maxPartitions,
            idleTimeout: BoundedLimiterOptionsHelper.IdleTimeout(opts, targetWindow),
            timeProvider: timeProvider,
            comparer: StringComparer.Ordinal);
    }

    public int ActiveCallerPartitions => _callerLimiter.ActivePartitionCount;
    public int ActiveTargetPartitions => _targetLimiter.ActivePartitionCount;

    public int EvictIdle() => _callerLimiter.EvictIdle() + _targetLimiter.EvictIdle();

    public bool TryAcquire(string callerUserId, Guid targetUserId, Guid targetDeviceId, out TimeSpan retryAfter)
    {
        if (!_callerLimiter.TryAcquirePermit($"c:{callerUserId}", out retryAfter))
            return false;

        return TryAcquireTarget(targetUserId, targetDeviceId, out retryAfter);
    }

    public bool TryAcquireTarget(Guid targetUserId, Guid targetDeviceId, out TimeSpan retryAfter) =>
        _targetLimiter.TryAcquirePermit($"t:{targetUserId:D}:{targetDeviceId:D}", out retryAfter);

    public void Dispose()
    {
        _callerLimiter.Dispose();
        _targetLimiter.Dispose();
    }
}

/// <summary>
/// SEC-33: bounded partitioned limiter per (callerDevice, targetDevice) for session-reset requests.
/// Process-local per server instance (distributed Redis-backed limiter is future work).
/// </summary>
public sealed class PartitionedSessionResetRateLimiter : ISessionResetRateLimiter, IDisposable
{
    private readonly BoundedPartitionedRateLimiter<string> _limiter;

    public PartitionedSessionResetRateLimiter(
        IOptions<RateLimitOptions> options,
        TimeProvider? timeProvider = null)
    {
        var opts = options.Value;
        var window = TimeSpan.FromSeconds(Math.Max(1, opts.SessionResetWindowSeconds));
        _limiter = new BoundedPartitionedRateLimiter<string>(
            permitLimit: opts.SessionResetPermitLimit,
            window: window,
            maxPartitions: BoundedLimiterOptionsHelper.MaxPartitions(opts),
            idleTimeout: BoundedLimiterOptionsHelper.IdleTimeout(opts, window),
            timeProvider: timeProvider,
            comparer: StringComparer.Ordinal);
    }

    public int ActivePartitions => _limiter.ActivePartitionCount;

    public int EvictIdle() => _limiter.EvictIdle();

    public bool TryAcquire(Guid callerDeviceId, Guid targetDeviceId, out TimeSpan retryAfter) =>
        _limiter.TryAcquirePermit($"{callerDeviceId:D}->{targetDeviceId:D}", out retryAfter);

    public void Dispose() => _limiter.Dispose();
}

/// <summary>
/// SEC-33: bounded partitioned limiter per deviceId for unauthenticated login challenge requests
/// (the per-IP limit is the ASP.NET Core <c>"auth-login"</c> policy).
/// Process-local per server instance (distributed Redis-backed limiter is future work).
/// </summary>
public sealed class PartitionedLoginChallengeRateLimiter : ILoginChallengeRateLimiter, IDisposable
{
    private readonly BoundedPartitionedRateLimiter<Guid> _limiter;

    public PartitionedLoginChallengeRateLimiter(
        IOptions<RateLimitOptions> options,
        TimeProvider? timeProvider = null)
    {
        var opts = options.Value;
        var window = TimeSpan.FromSeconds(Math.Max(1, opts.LoginChallengeWindowSeconds));
        _limiter = new BoundedPartitionedRateLimiter<Guid>(
            permitLimit: Math.Max(1, opts.LoginChallengePermitLimit),
            window: window,
            maxPartitions: BoundedLimiterOptionsHelper.MaxPartitions(opts),
            idleTimeout: BoundedLimiterOptionsHelper.IdleTimeout(opts, window),
            timeProvider: timeProvider);
    }

    public int ActivePartitions => _limiter.ActivePartitionCount;

    public int EvictIdle() => _limiter.EvictIdle();

    public bool TryAcquire(Guid deviceId, out TimeSpan retryAfter) =>
        _limiter.TryAcquirePermit(deviceId, out retryAfter);

    public void Dispose() => _limiter.Dispose();
}

/// <summary>
/// SEC-33: bounded partitioned limiter keyed ONLY by recipient device id for anonymous sealed sends.
/// Process-local per server instance (distributed Redis-backed limiter is future work).
/// </summary>
public sealed class PartitionedSealedRecipientRateLimiter : ISealedRecipientRateLimiter, IDisposable
{
    private readonly BoundedPartitionedRateLimiter<Guid> _limiter;

    public PartitionedSealedRecipientRateLimiter(
        IOptions<RateLimitOptions> options,
        TimeProvider? timeProvider = null)
    {
        var opts = options.Value;
        var window = TimeSpan.FromSeconds(Math.Max(1, opts.SealedSendRecipientWindowSeconds));
        _limiter = new BoundedPartitionedRateLimiter<Guid>(
            permitLimit: Math.Max(1, opts.SealedSendRecipientPermitLimit),
            window: window,
            maxPartitions: BoundedLimiterOptionsHelper.MaxPartitions(opts),
            idleTimeout: BoundedLimiterOptionsHelper.IdleTimeout(opts, window),
            timeProvider: timeProvider);
    }

    public int ActivePartitions => _limiter.ActivePartitionCount;

    public int EvictIdle() => _limiter.EvictIdle();

    public bool TryAcquire(Guid recipientDeviceId, out TimeSpan retryAfter) =>
        _limiter.TryAcquirePermit(recipientDeviceId, out retryAfter);

    public void Dispose() => _limiter.Dispose();
}
