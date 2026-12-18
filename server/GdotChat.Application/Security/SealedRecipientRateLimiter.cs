using System.Collections.Concurrent;
using GdotChat.Application.Options;
using Microsoft.Extensions.Options;

namespace GdotChat.Application.Security;

/// <summary>
/// Round 6: in-memory fixed-window rate limiter keyed ONLY by recipient device id.
/// Protects a single inbox from flooding on anonymous sealed endpoints without storing sender data.
/// </summary>
public interface ISealedRecipientRateLimiter
{
    bool TryAcquire(Guid recipientDeviceId);
}

public sealed class SealedRecipientRateLimiter : ISealedRecipientRateLimiter
{
    private sealed class Bucket
    {
        public long WindowStartSec;
        public int Count;
    }

    private readonly ConcurrentDictionary<Guid, Bucket> _buckets = new();
    private readonly RateLimitOptions _options;

    public SealedRecipientRateLimiter(IOptions<RateLimitOptions> options) =>
        _options = options.Value;

    public bool TryAcquire(Guid recipientDeviceId)
    {
        var limit = Math.Max(1, _options.SealedSendRecipientPermitLimit);
        var windowSec = Math.Max(1, _options.SealedSendRecipientWindowSeconds);
        var nowSec = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        var windowStart = nowSec - (nowSec % windowSec);

        var bucket = _buckets.GetOrAdd(recipientDeviceId, _ => new Bucket { WindowStartSec = windowStart, Count = 0 });
        lock (bucket)
        {
            if (bucket.WindowStartSec != windowStart)
            {
                bucket.WindowStartSec = windowStart;
                bucket.Count = 0;
            }
            if (bucket.Count >= limit)
                return false;
            bucket.Count++;
            return true;
        }
    }
}
