using GdotChat.Application.Federation;
using GdotChat.Application.Options;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using StackExchange.Redis;

namespace GdotChat.Infrastructure.Federation;

/// <summary>
/// PERF-12: Distributed per-(deviceId, destinationDomain, category) fair-share rate limiter
/// using atomic Redis Lua scripts (including all-or-nothing multi-peer acquisition).
/// Keys use a <c>{deviceId}</c> hash tag for Redis Cluster slot locality.
/// Falls back to an in-memory <see cref="FederationDevicePeerRateLimiter"/> on Redis errors.
/// </summary>
public sealed class RedisFederationDevicePeerRateLimiter : IFederationDevicePeerRateLimiter
{
    internal const string SingleAcquireLua = """
        local current = redis.call('INCR', KEYS[1])
        if current == 1 then
            redis.call('PEXPIRE', KEYS[1], ARGV[1])
        end
        local pttl = redis.call('PTTL', KEYS[1])
        return {current, pttl}
        """;

    internal const string MultiAcquireLua = """
        local limit = tonumber(ARGV[1])
        local windowMs = tonumber(ARGV[2])
        for i = 1, #KEYS do
            local current = tonumber(redis.call('GET', KEYS[i]) or '0')
            if current >= limit then
                local pttl = redis.call('PTTL', KEYS[i])
                return {0, i, pttl}
            end
        end
        for i = 1, #KEYS do
            local nextVal = redis.call('INCR', KEYS[i])
            if nextVal == 1 then
                redis.call('PEXPIRE', KEYS[i], windowMs)
            end
        end
        return {1, 0, 0}
        """;

    private readonly IConnectionMultiplexer _multiplexer;
    private readonly IOptionsMonitor<FederationOptions> _options;
    private readonly TimeProvider _timeProvider;
    private readonly string _keyPrefix;
    private readonly FederationDevicePeerRateLimiter _fallback;
    private readonly ILogger<RedisFederationDevicePeerRateLimiter> _logger;
    private long _lastWarningUnixMs;

    public RedisFederationDevicePeerRateLimiter(
        IConnectionMultiplexer multiplexer,
        IOptionsMonitor<FederationOptions> options,
        TimeProvider? timeProvider = null,
        string? keyPrefix = null,
        ILogger<RedisFederationDevicePeerRateLimiter>? logger = null)
    {
        _multiplexer = multiplexer;
        _options = options;
        _timeProvider = timeProvider ?? TimeProvider.System;
        _keyPrefix = RedisFederationKeyHelper.NormalizePrefix(keyPrefix);
        _fallback = new FederationDevicePeerRateLimiter(options, _timeProvider);
        _logger = logger ?? NullLogger<RedisFederationDevicePeerRateLimiter>.Instance;
    }

    public FederationDevicePeerRateLimitResult TryAcquire(
        Guid deviceId,
        string destinationDomain,
        FederationRateLimitCategory category)
    {
        var opts = _options.CurrentValue;
        var limit = GetLimit(opts, category);
        if (limit <= 0)
            return new FederationDevicePeerRateLimitResult(true, 0, 0);

        var windowSeconds = Math.Max(1, opts.DevicePeerRateLimitWindowSeconds);
        var windowMs = (long)windowSeconds * 1000L;
        var now = _timeProvider.GetUtcNow();
        var windowBucket = now.ToUnixTimeMilliseconds() / windowMs;
        var key = BuildKey(deviceId, RedisFederationKeyHelper.NormalizeDomain(destinationDomain), category, windowBucket);

        try
        {
            var db = _multiplexer.GetDatabase();
            var result = (RedisResult[]?)db.ScriptEvaluate(
                SingleAcquireLua,
                [key],
                [windowMs]);

            if (result is null || result.Length < 2)
                throw new RedisException("Unexpected Lua script response from device-peer limiter.");

            var count = (long)result[0];
            var pttlMs = (long)result[1];
            if (count <= limit)
                return new FederationDevicePeerRateLimitResult(true, 0, limit);

            return new FederationDevicePeerRateLimitResult(false, ComputeRetryAfterSeconds(pttlMs, windowSeconds), limit);
        }
        catch (Exception ex) when (ex is RedisException or TimeoutException)
        {
            RedisFederationKeyHelper.LogThrottledWarning(
                _logger,
                ref _lastWarningUnixMs,
                now,
                ex,
                nameof(RedisFederationDevicePeerRateLimiter),
                "falling back to local in-memory device-peer limiter");
            return _fallback.TryAcquire(deviceId, destinationDomain, category);
        }
    }

    public FederationDevicePeerRateLimitResult TryAcquireAll(
        Guid deviceId,
        IReadOnlyCollection<string> destinationDomains,
        FederationRateLimitCategory category,
        out string? limitedDomain)
    {
        limitedDomain = null;
        if (destinationDomains.Count == 0)
            return new FederationDevicePeerRateLimitResult(true, 0, 0);

        var opts = _options.CurrentValue;
        var limit = GetLimit(opts, category);
        if (limit <= 0)
            return new FederationDevicePeerRateLimitResult(true, 0, 0);

        var distinctDomains = destinationDomains
            .Select(RedisFederationKeyHelper.NormalizeDomain)
            .Distinct(StringComparer.Ordinal)
            .OrderBy(d => d, StringComparer.Ordinal)
            .ToArray();

        if (distinctDomains.Length == 1)
        {
            var single = TryAcquire(deviceId, distinctDomains[0], category);
            if (!single.Allowed)
                limitedDomain = distinctDomains[0];
            return single;
        }

        var windowSeconds = Math.Max(1, opts.DevicePeerRateLimitWindowSeconds);
        var windowMs = (long)windowSeconds * 1000L;
        var now = _timeProvider.GetUtcNow();
        var windowBucket = now.ToUnixTimeMilliseconds() / windowMs;
        var keys = distinctDomains
            .Select(d => BuildKey(deviceId, d, category, windowBucket))
            .ToArray();

        try
        {
            var db = _multiplexer.GetDatabase();
            var result = (RedisResult[]?)db.ScriptEvaluate(
                MultiAcquireLua,
                keys,
                [limit, windowMs]);

            if (result is null || result.Length < 3)
                throw new RedisException("Unexpected Lua script response from multi-peer device limiter.");

            var allowed = (long)result[0] == 1;
            if (allowed)
                return new FederationDevicePeerRateLimitResult(true, 0, limit);

            var limitedIndex = (int)(long)result[1] - 1;
            var pttlMs = (long)result[2];
            limitedDomain = limitedIndex >= 0 && limitedIndex < distinctDomains.Length
                ? distinctDomains[limitedIndex]
                : distinctDomains[0];

            return new FederationDevicePeerRateLimitResult(false, ComputeRetryAfterSeconds(pttlMs, windowSeconds), limit);
        }
        catch (Exception ex) when (ex is RedisException or TimeoutException)
        {
            RedisFederationKeyHelper.LogThrottledWarning(
                _logger,
                ref _lastWarningUnixMs,
                now,
                ex,
                nameof(RedisFederationDevicePeerRateLimiter),
                "falling back to local in-memory multi-peer device limiter");
            return _fallback.TryAcquireAll(deviceId, destinationDomains, category, out limitedDomain);
        }
    }

    private RedisKey BuildKey(Guid deviceId, string normalizedDomain, FederationRateLimitCategory category, long windowBucket)
    {
        var domainHash = RedisFederationKeyHelper.HashHex(normalizedDomain);
        return (RedisKey)$"{_keyPrefix}rl:dp:{{{deviceId:N}}}:{(int)category}:{domainHash}:{windowBucket}";
    }

    private static int ComputeRetryAfterSeconds(long pttlMs, int fallbackWindowSeconds)
    {
        if (pttlMs <= 0)
            return Math.Max(1, fallbackWindowSeconds);
        return Math.Max(1, (int)Math.Ceiling(pttlMs / 1000.0));
    }

    private static int GetLimit(FederationOptions opts, FederationRateLimitCategory category) =>
        category switch
        {
            FederationRateLimitCategory.Lookup => opts.PerDevicePerPeerLookupPerMinute,
            FederationRateLimitCategory.Send => opts.PerDevicePerPeerSendPerMinute,
            FederationRateLimitCategory.Media => opts.PerDevicePerPeerMediaPerMinute,
            _ => 0,
        };
}
