using GdotChat.Application.Federation;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using StackExchange.Redis;

namespace GdotChat.Infrastructure.Federation;

/// <summary>
/// PERF-12: Distributed per-peer 1-minute rate limiter backed by an atomic Redis Lua
/// <c>INCR</c> + <c>PEXPIRE</c> window counter. Falls back to an in-memory
/// <see cref="PeerRateLimiter"/> on Redis errors so rate limiting is never silently disabled.
/// </summary>
public sealed class RedisPeerRateLimiter : IPeerRateLimiter
{
    private const long WindowMs = 60_000;

    internal const string IncrementWithTtlLua = """
        local current = redis.call('INCR', KEYS[1])
        if current == 1 then
            redis.call('PEXPIRE', KEYS[1], ARGV[1])
        end
        return current
        """;

    private readonly IConnectionMultiplexer _multiplexer;
    private readonly string _keyPrefix;
    private readonly string _scope;
    private readonly PeerRateLimiter _fallback = new();
    private readonly ILogger<RedisPeerRateLimiter> _logger;
    private long _lastWarningUnixMs;

    public RedisPeerRateLimiter(
        IConnectionMultiplexer multiplexer,
        string scope = "peer",
        string? keyPrefix = null,
        ILogger<RedisPeerRateLimiter>? logger = null)
    {
        _multiplexer = multiplexer;
        _scope = string.IsNullOrWhiteSpace(scope) ? "peer" : scope.Trim().ToLowerInvariant();
        _keyPrefix = RedisFederationKeyHelper.NormalizePrefix(keyPrefix);
        _logger = logger ?? NullLogger<RedisPeerRateLimiter>.Instance;
    }

    public bool TryAcquire(string peerDomain, int maxPerMinute, DateTimeOffset? now = null)
    {
        if (maxPerMinute <= 0)
            return true;

        var ts = now ?? DateTimeOffset.UtcNow;
        var normalizedPeer = RedisFederationKeyHelper.NormalizeDomain(peerDomain);
        var windowBucket = ts.ToUnixTimeMilliseconds() / WindowMs;
        var hash = RedisFederationKeyHelper.HashHex($"{_scope}\0{normalizedPeer}");
        var key = (RedisKey)$"{_keyPrefix}rl:{_scope}:{hash}:{windowBucket}";

        try
        {
            var db = _multiplexer.GetDatabase();
            var result = db.ScriptEvaluate(
                IncrementWithTtlLua,
                [key],
                [WindowMs]);
            var count = (long)result;
            return count <= maxPerMinute;
        }
        catch (Exception ex) when (ex is RedisException or TimeoutException)
        {
            RedisFederationKeyHelper.LogThrottledWarning(
                _logger,
                ref _lastWarningUnixMs,
                ts,
                ex,
                nameof(RedisPeerRateLimiter),
                $"falling back to local in-memory limiter (scope={_scope})");
            return _fallback.TryAcquire(peerDomain, maxPerMinute, ts);
        }
    }
}

/// <summary>
/// PERF-12: Isolated Redis-backed rate limiters for mesh relay envelopes and route gossip announcements.
/// </summary>
public sealed class RedisMeshRateLimiters : IMeshRateLimiters
{
    public RedisMeshRateLimiters(
        IConnectionMultiplexer multiplexer,
        string? keyPrefix = null,
        ILogger<RedisPeerRateLimiter>? logger = null)
    {
        Relay = new RedisPeerRateLimiter(multiplexer, scope: "mesh-relay", keyPrefix: keyPrefix, logger: logger);
        Routes = new RedisPeerRateLimiter(multiplexer, scope: "mesh-routes", keyPrefix: keyPrefix, logger: logger);
    }

    public IPeerRateLimiter Relay { get; }
    public IPeerRateLimiter Routes { get; }
}
