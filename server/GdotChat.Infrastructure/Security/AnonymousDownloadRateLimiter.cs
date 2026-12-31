using System.Threading.RateLimiting;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using Microsoft.Extensions.Options;

namespace GdotChat.Infrastructure.Security;

public sealed class AnonymousDownloadRateLimiter : IAnonymousDownloadRateLimiter, IDisposable
{
    private readonly BoundedPartitionedRateLimiter<string> _photoPerToken;
    private readonly FixedWindowRateLimiter _photoGlobal;
    private readonly int _photoWindowSeconds;

    private readonly BoundedPartitionedRateLimiter<string> _attachmentPerToken;
    private readonly FixedWindowRateLimiter _attachmentGlobal;
    private readonly int _attachmentWindowSeconds;

    public AnonymousDownloadRateLimiter(
        IOptions<ProfilePhotoOptions> photoOptions,
        IOptions<AttachmentOptions> attachmentOptions,
        IOptions<RateLimitOptions> rateLimitOptions,
        TimeProvider? timeProvider = null)
    {
        var po = photoOptions.Value;
        var ao = attachmentOptions.Value;
        var rlo = rateLimitOptions.Value;
        var maxPartitions = Math.Max(1, rlo.LimiterMaxPartitions);
        var idleOverride = rlo.LimiterIdleTimeoutSeconds > 0
            ? TimeSpan.FromSeconds(rlo.LimiterIdleTimeoutSeconds)
            : (TimeSpan?)null;

        _photoWindowSeconds = Math.Max(1, po.AnonymousDownloadWindowSeconds);
        var photoWindow = TimeSpan.FromSeconds(_photoWindowSeconds);
        _photoPerToken = new BoundedPartitionedRateLimiter<string>(
            permitLimit: Math.Max(1, po.DownloadPermitLimit),
            window: photoWindow,
            maxPartitions: maxPartitions,
            idleTimeout: idleOverride,
            timeProvider: timeProvider,
            comparer: StringComparer.Ordinal);
        _photoGlobal = new FixedWindowRateLimiter(new FixedWindowRateLimiterOptions
        {
            PermitLimit = Math.Max(1, po.AnonymousDownloadGlobalPermitLimit),
            Window = photoWindow,
            QueueLimit = 0,
            AutoReplenishment = true,
        });

        _attachmentWindowSeconds = Math.Max(1, ao.AnonymousChunkDownloadWindowSeconds);
        var attWindow = TimeSpan.FromSeconds(_attachmentWindowSeconds);
        _attachmentPerToken = new BoundedPartitionedRateLimiter<string>(
            permitLimit: Math.Max(1, ao.ChunkPermitLimit),
            window: attWindow,
            maxPartitions: maxPartitions,
            idleTimeout: idleOverride,
            timeProvider: timeProvider,
            comparer: StringComparer.Ordinal);
        _attachmentGlobal = new FixedWindowRateLimiter(new FixedWindowRateLimiterOptions
        {
            PermitLimit = Math.Max(1, ao.AnonymousChunkDownloadGlobalPermitLimit),
            Window = attWindow,
            QueueLimit = 0,
            AutoReplenishment = true,
        });
    }

    public AnonymousDownloadLimitDecision TryAcquireProfilePhoto(string tokenPartitionKey) =>
        Acquire(_photoPerToken, _photoGlobal, tokenPartitionKey, _photoWindowSeconds);

    public AnonymousDownloadLimitDecision TryAcquireAttachmentChunk(string tokenPartitionKey) =>
        Acquire(_attachmentPerToken, _attachmentGlobal, tokenPartitionKey, _attachmentWindowSeconds);

    private static AnonymousDownloadLimitDecision Acquire(
        BoundedPartitionedRateLimiter<string> perToken,
        FixedWindowRateLimiter global,
        string key,
        int defaultRetrySeconds)
    {
        using var tokenLease = perToken.AttemptAcquire(key);
        if (!tokenLease.IsAcquired)
            return new(false, RetryAfterOf(tokenLease, defaultRetrySeconds));

        using var globalLease = global.AttemptAcquire();
        if (!globalLease.IsAcquired)
            return new(false, RetryAfterOf(globalLease, defaultRetrySeconds));

        return new(true, 0);
    }

    private static int RetryAfterOf(RateLimitLease lease, int fallbackSeconds)
    {
        if (lease.TryGetMetadata(MetadataName.RetryAfter, out var retryAfter))
            return Math.Max(1, (int)Math.Ceiling(retryAfter.TotalSeconds));
        return Math.Max(1, fallbackSeconds);
    }

    public void Dispose()
    {
        _photoPerToken.Dispose();
        _photoGlobal.Dispose();
        _attachmentPerToken.Dispose();
        _attachmentGlobal.Dispose();
    }
}
