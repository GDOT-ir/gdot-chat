using GdotChat.Application.Federation;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using StackExchange.Redis;

namespace GdotChat.Infrastructure.Federation;

/// <summary>
/// PERF-12: Distributed, replay-safe S2S nonce cache backed by atomic Redis <c>SET NX PX</c>.
/// Fails closed on any Redis error so a replayed S2S request is never accepted while Redis is unreachable.
/// Stores only a SHA-256 hash of <c>(originDomain, nonce)</c> with a short bounded TTL.
/// </summary>
public sealed class RedisS2SNonceCache : IS2SNonceCache
{
    private readonly IConnectionMultiplexer _multiplexer;
    private readonly string _keyPrefix;
    private readonly ILogger<RedisS2SNonceCache> _logger;
    private long _lastWarningUnixMs;

    public RedisS2SNonceCache(
        IConnectionMultiplexer multiplexer,
        string? keyPrefix = null,
        ILogger<RedisS2SNonceCache>? logger = null)
    {
        _multiplexer = multiplexer;
        _keyPrefix = RedisFederationKeyHelper.NormalizePrefix(keyPrefix);
        _logger = logger ?? NullLogger<RedisS2SNonceCache>.Instance;
    }

    public bool TryRecord(string originDomain, string nonce, DateTimeOffset now, TimeSpan ttl) =>
        Record(originDomain, nonce, now, ttl) == S2SNonceRecordStatus.Recorded;

    public S2SNonceRecordStatus Record(string originDomain, string nonce, DateTimeOffset now, TimeSpan ttl)
    {
        var normalizedOrigin = RedisFederationKeyHelper.NormalizeDomain(originDomain);
        var hash = RedisFederationKeyHelper.HashHex($"{normalizedOrigin}\0{nonce}");
        var key = (RedisKey)$"{_keyPrefix}nonce:{hash}";
        var effectiveTtl = ttl <= TimeSpan.Zero ? TimeSpan.FromMilliseconds(1) : ttl;

        try
        {
            var db = _multiplexer.GetDatabase();
            var set = db.StringSet(key, "1", effectiveTtl, when: When.NotExists);
            return set ? S2SNonceRecordStatus.Recorded : S2SNonceRecordStatus.Replay;
        }
        catch (Exception ex) when (ex is RedisException or TimeoutException)
        {
            RedisFederationKeyHelper.LogThrottledWarning(
                _logger,
                ref _lastWarningUnixMs,
                now,
                ex,
                nameof(RedisS2SNonceCache),
                "failing closed and rejecting S2S request");
            return S2SNonceRecordStatus.Unavailable;
        }
    }
}
