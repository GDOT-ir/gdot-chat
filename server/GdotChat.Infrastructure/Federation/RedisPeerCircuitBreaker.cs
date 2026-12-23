using GdotChat.Application.Federation;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using StackExchange.Redis;

namespace GdotChat.Infrastructure.Federation;

/// <summary>
/// PERF-12: Distributed per-peer circuit breaker backed by atomic Redis Hash + Lua scripts.
/// Synchronizes failure counts and open-until timestamps across all API replicas so a dead peer
/// trips open globally instead of only on the replica that hit it.
/// Falls back to an in-memory <see cref="PeerCircuitBreaker"/> on Redis errors.
/// </summary>
public sealed class RedisPeerCircuitBreaker : IPeerCircuitBreaker
{
    private const string FailuresField = "failures";
    private const string OpenUntilMsField = "openUntilMs";
    private const string LastErrorField = "lastError";

    internal const string IsOpenLua = """
        local raw = redis.call('HGET', KEYS[1], 'openUntilMs')
        if not raw then return 0 end
        local openUntil = tonumber(raw)
        if not openUntil then return 0 end
        local nowMs = tonumber(ARGV[1])
        if nowMs >= openUntil then
            redis.call('HDEL', KEYS[1], 'openUntilMs')
            return 0
        end
        return 1
        """;

    internal const string RecordFailureLua = """
        local failures = redis.call('HINCRBY', KEYS[1], 'failures', 1)
        if ARGV[4] ~= '' then
            redis.call('HSET', KEYS[1], 'lastError', ARGV[4])
        else
            redis.call('HDEL', KEYS[1], 'lastError')
        end
        local threshold = tonumber(ARGV[1])
        local openUntilMs = tonumber(ARGV[2])
        if failures >= threshold then
            redis.call('HSET', KEYS[1], 'openUntilMs', tostring(openUntilMs))
        end
        redis.call('PEXPIRE', KEYS[1], ARGV[3])
        return failures
        """;

    private readonly IConnectionMultiplexer _multiplexer;
    private readonly int _failureThreshold;
    private readonly TimeSpan _openDuration;
    private readonly Func<DateTimeOffset> _clock;
    private readonly string _keyPrefix;
    private readonly long _stateTtlMs;
    private readonly PeerCircuitBreaker _fallback;
    private readonly ILogger<RedisPeerCircuitBreaker> _logger;
    private long _lastWarningUnixMs;

    public RedisPeerCircuitBreaker(
        IConnectionMultiplexer multiplexer,
        int failureThreshold = 5,
        TimeSpan? openDuration = null,
        Func<DateTimeOffset>? clock = null,
        string? keyPrefix = null,
        ILogger<RedisPeerCircuitBreaker>? logger = null)
    {
        _multiplexer = multiplexer;
        _failureThreshold = Math.Max(1, failureThreshold);
        _openDuration = openDuration ?? TimeSpan.FromSeconds(60);
        _clock = clock ?? (() => DateTimeOffset.UtcNow);
        _keyPrefix = RedisFederationKeyHelper.NormalizePrefix(keyPrefix);
        _stateTtlMs = Math.Max((long)(_openDuration.TotalMilliseconds * 10), (long)TimeSpan.FromHours(1).TotalMilliseconds);
        _fallback = new PeerCircuitBreaker(_failureThreshold, _openDuration, _clock);
        _logger = logger ?? NullLogger<RedisPeerCircuitBreaker>.Instance;
    }

    public bool IsOpen(string peerDomain)
    {
        var now = _clock();
        var key = BuildKey(peerDomain);
        try
        {
            var db = _multiplexer.GetDatabase();
            var result = db.ScriptEvaluate(IsOpenLua, [key], [now.ToUnixTimeMilliseconds()]);
            return (long)result == 1;
        }
        catch (Exception ex) when (ex is RedisException or TimeoutException)
        {
            RedisFederationKeyHelper.LogThrottledWarning(
                _logger,
                ref _lastWarningUnixMs,
                now,
                ex,
                nameof(RedisPeerCircuitBreaker),
                "falling back to local in-memory circuit breaker");
            return _fallback.IsOpen(peerDomain);
        }
    }

    public void RecordSuccess(string peerDomain)
    {
        var now = _clock();
        var key = BuildKey(peerDomain);
        try
        {
            var db = _multiplexer.GetDatabase();
            db.KeyDelete(key);
            _fallback.RecordSuccess(peerDomain);
        }
        catch (Exception ex) when (ex is RedisException or TimeoutException)
        {
            RedisFederationKeyHelper.LogThrottledWarning(
                _logger,
                ref _lastWarningUnixMs,
                now,
                ex,
                nameof(RedisPeerCircuitBreaker),
                "falling back to local in-memory circuit breaker on success");
            _fallback.RecordSuccess(peerDomain);
        }
    }

    public void RecordFailure(string peerDomain, string? error = null)
    {
        var now = _clock();
        var key = BuildKey(peerDomain);
        var openUntilMs = now.Add(_openDuration).ToUnixTimeMilliseconds();
        var sanitizedError = RedisFederationKeyHelper.TruncateError(error) ?? string.Empty;

        try
        {
            var db = _multiplexer.GetDatabase();
            db.ScriptEvaluate(
                RecordFailureLua,
                [key],
                [_failureThreshold, openUntilMs, _stateTtlMs, sanitizedError]);
        }
        catch (Exception ex) when (ex is RedisException or TimeoutException)
        {
            RedisFederationKeyHelper.LogThrottledWarning(
                _logger,
                ref _lastWarningUnixMs,
                now,
                ex,
                nameof(RedisPeerCircuitBreaker),
                "falling back to local in-memory circuit breaker on failure");
            _fallback.RecordFailure(peerDomain, error);
        }
    }

    public (string State, int ConsecutiveFailures, DateTimeOffset? OpenedUntil, string? LastError) GetSnapshot(string peerDomain)
    {
        var now = _clock();
        var key = BuildKey(peerDomain);

        try
        {
            var db = _multiplexer.GetDatabase();
            var values = db.HashGet(key, [FailuresField, OpenUntilMsField, LastErrorField]);
            var failures = values[0].HasValue && int.TryParse(values[0].ToString(), out var f) ? f : 0;
            DateTimeOffset? openedUntil = values[1].HasValue && long.TryParse(values[1].ToString(), out var ms)
                ? DateTimeOffset.FromUnixTimeMilliseconds(ms)
                : null;
            var lastError = values[2].HasValue ? values[2].ToString() : null;
            if (string.IsNullOrEmpty(lastError))
                lastError = null;

            var isOpen = openedUntil is not null && now < openedUntil.Value;
            return (isOpen ? "open" : "closed", failures, openedUntil, lastError);
        }
        catch (Exception ex) when (ex is RedisException or TimeoutException)
        {
            RedisFederationKeyHelper.LogThrottledWarning(
                _logger,
                ref _lastWarningUnixMs,
                now,
                ex,
                nameof(RedisPeerCircuitBreaker),
                "falling back to local in-memory circuit breaker snapshot");
            return _fallback.GetSnapshot(peerDomain);
        }
    }

    private RedisKey BuildKey(string peerDomain)
    {
        var normalized = RedisFederationKeyHelper.NormalizeDomain(peerDomain);
        return (RedisKey)$"{_keyPrefix}cb:{RedisFederationKeyHelper.HashHex(normalized)}";
    }
}
