using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Collections.Concurrent;
using System.Reflection;
using System.Security.Cryptography;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Options;
using GdotChat.Infrastructure;
using GdotChat.Infrastructure.Federation;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using StackExchange.Redis;

namespace GdotChat.Tests.Federation;

public sealed class RedisFederationStatePerf12Tests
{
    private sealed class MutableOptionsMonitor<T>(T value) : IOptionsMonitor<T>
    {
        public T CurrentValue { get; set; } = value;
        public T Get(string? name) => CurrentValue;
        public IDisposable OnChange(Action<T, string?> listener) => NullDisposable.Instance;
        private sealed class NullDisposable : IDisposable
        {
            public static readonly NullDisposable Instance = new();
            public void Dispose() { }
        }
    }

    private sealed class ManualTimeProvider(DateTimeOffset initial) : TimeProvider
    {
        private DateTimeOffset _now = initial;
        public override DateTimeOffset GetUtcNow() => _now;
        public void Advance(TimeSpan delta) => _now = _now.Add(delta);
    }

    /// <summary>
    /// Deterministic in-memory fake backing store supporting the exact StackExchange.Redis operations
    /// and Lua scripts used by PERF-12 Federation &amp; Mesh state classes.
    /// </summary>
    private sealed class FakeRedisStore
    {
        private sealed class StringEntry
        {
            public string Value = "";
            public DateTimeOffset? ExpiresAt;
        }

        private sealed class HashEntryState
        {
            public Dictionary<string, string> Fields = new(StringComparer.Ordinal);
            public DateTimeOffset? ExpiresAt;
        }

        private readonly object _lock = new();
        private readonly Dictionary<string, StringEntry> _strings = new(StringComparer.Ordinal);
        private readonly Dictionary<string, HashEntryState> _hashes = new(StringComparer.Ordinal);
        private readonly Func<DateTimeOffset> _clock;

        public Exception? ThrowOnCall { get; set; }
        public int HashGetAllCount { get; private set; }

        public FakeRedisStore(Func<DateTimeOffset>? clock = null)
        {
            _clock = clock ?? (() => DateTimeOffset.UtcNow);
        }

        public IReadOnlyCollection<string> AllStringKeys()
        {
            lock (_lock)
            {
                PurgeExpiredLocked();
                return _strings.Keys.ToList();
            }
        }

        public IReadOnlyDictionary<string, string> HashSnapshot(string key)
        {
            lock (_lock)
            {
                PurgeExpiredLocked();
                return _hashes.TryGetValue(key, out var h)
                    ? new Dictionary<string, string>(h.Fields, StringComparer.Ordinal)
                    : new Dictionary<string, string>(StringComparer.Ordinal);
            }
        }

        public IConnectionMultiplexer CreateMultiplexer()
        {
            var db = CreateDatabase();
            return DispatchProxy.Create<IConnectionMultiplexer, MultiplexerProxy>() switch
            {
                var proxy => ConfigureMux(proxy, db),
            };
        }

        private static IConnectionMultiplexer ConfigureMux(IConnectionMultiplexer proxy, IDatabase db)
        {
            ((MultiplexerProxy)(object)proxy).Database = db;
            return proxy;
        }

        private IDatabase CreateDatabase()
        {
            var proxy = DispatchProxy.Create<IDatabase, DatabaseProxy>();
            ((DatabaseProxy)(object)proxy).Store = this;
            return proxy;
        }

        private void CheckFault()
        {
            if (ThrowOnCall is not null)
                throw ThrowOnCall;
        }

        private void PurgeExpiredLocked()
        {
            var now = _clock();
            foreach (var k in _strings.Where(kv => kv.Value.ExpiresAt is DateTimeOffset e && e <= now).Select(kv => kv.Key).ToList())
                _strings.Remove(k);
            foreach (var k in _hashes.Where(kv => kv.Value.ExpiresAt is DateTimeOffset e && e <= now).Select(kv => kv.Key).ToList())
                _hashes.Remove(k);
        }

        private bool StringSet(RedisKey key, RedisValue value, TimeSpan? expiry, When when)
        {
            CheckFault();
            lock (_lock)
            {
                PurgeExpiredLocked();
                var k = key.ToString();
                var exists = _strings.ContainsKey(k) || _hashes.ContainsKey(k);
                if (when == When.NotExists && exists) return false;
                if (when == When.Exists && !exists) return false;

                _strings[k] = new StringEntry
                {
                    Value = value.ToString(),
                    ExpiresAt = expiry is TimeSpan ttl ? _clock().Add(ttl) : null,
                };
                return true;
            }
        }

        private bool KeyDelete(RedisKey key)
        {
            CheckFault();
            lock (_lock)
            {
                var k = key.ToString();
                var removedStr = _strings.Remove(k);
                var removedHash = _hashes.Remove(k);
                return removedStr || removedHash;
            }
        }

        private bool HashSet(RedisKey key, RedisValue field, RedisValue value)
        {
            CheckFault();
            lock (_lock)
            {
                PurgeExpiredLocked();
                var k = key.ToString();
                if (!_hashes.TryGetValue(k, out var h))
                {
                    h = new HashEntryState();
                    _hashes[k] = h;
                }
                var f = field.ToString();
                var isNew = !h.Fields.ContainsKey(f);
                h.Fields[f] = value.ToString();
                return isNew;
            }
        }

        private bool HashDelete(RedisKey key, RedisValue field)
        {
            CheckFault();
            lock (_lock)
            {
                PurgeExpiredLocked();
                var k = key.ToString();
                if (!_hashes.TryGetValue(k, out var h)) return false;
                var removed = h.Fields.Remove(field.ToString());
                if (h.Fields.Count == 0) _hashes.Remove(k);
                return removed;
            }
        }

        private RedisValue HashGet(RedisKey key, RedisValue field)
        {
            CheckFault();
            lock (_lock)
            {
                PurgeExpiredLocked();
                if (_hashes.TryGetValue(key.ToString(), out var h) &&
                    h.Fields.TryGetValue(field.ToString(), out var val))
                    return val;
                return RedisValue.Null;
            }
        }

        private RedisValue[] HashGetMany(RedisKey key, RedisValue[] fields)
        {
            CheckFault();
            lock (_lock)
            {
                PurgeExpiredLocked();
                var result = new RedisValue[fields.Length];
                _hashes.TryGetValue(key.ToString(), out var h);
                for (var i = 0; i < fields.Length; i++)
                {
                    result[i] = h is not null && h.Fields.TryGetValue(fields[i].ToString(), out var v)
                        ? (RedisValue)v
                        : RedisValue.Null;
                }
                return result;
            }
        }

        private HashEntry[] HashGetAll(RedisKey key)
        {
            CheckFault();
            lock (_lock)
            {
                HashGetAllCount++;
                PurgeExpiredLocked();
                if (!_hashes.TryGetValue(key.ToString(), out var h))
                    return Array.Empty<HashEntry>();
                return h.Fields.Select(kv => new HashEntry(kv.Key, kv.Value)).ToArray();
            }
        }

        private RedisResult ScriptEvaluate(string script, RedisKey[] keys, RedisValue[] values)
        {
            CheckFault();
            lock (_lock)
            {
                PurgeExpiredLocked();
                if (script.Contains("redis.call('INCR', KEYS[1])", StringComparison.Ordinal) && !script.Contains("PTTL", StringComparison.Ordinal))
                {
                    var count = IncrementWithTtlLocked(keys[0].ToString(), (long)values[0]);
                    return RedisResult.Create(count);
                }
                if (script.Contains("redis.call('INCR', KEYS[1])", StringComparison.Ordinal) && script.Contains("PTTL", StringComparison.Ordinal))
                {
                    var k = keys[0].ToString();
                    var count = IncrementWithTtlLocked(k, (long)values[0]);
                    var pttl = GetPttlLocked(k);
                    return RedisResult.Create([RedisResult.Create(count), RedisResult.Create(pttl)]);
                }
                if (script.Contains("for i = 1, #KEYS do", StringComparison.Ordinal))
                {
                    var limit = (long)values[0];
                    var windowMs = (long)values[1];
                    for (var i = 0; i < keys.Length; i++)
                    {
                        var k = keys[i].ToString();
                        var cur = _strings.TryGetValue(k, out var e) && long.TryParse(e.Value, out var n) ? n : 0;
                        if (cur >= limit)
                        {
                            return RedisResult.Create([
                                RedisResult.Create(0L),
                                RedisResult.Create((long)(i + 1)),
                                RedisResult.Create(GetPttlLocked(k)),
                            ]);
                        }
                    }
                    for (var i = 0; i < keys.Length; i++)
                    {
                        IncrementWithTtlLocked(keys[i].ToString(), windowMs);
                    }
                    return RedisResult.Create([RedisResult.Create(1L), RedisResult.Create(0L), RedisResult.Create(0L)]);
                }
                if (script.Contains("redis.call('HGET', KEYS[1], 'openUntilMs')", StringComparison.Ordinal))
                {
                    var k = keys[0].ToString();
                    var nowMs = (long)values[0];
                    if (!_hashes.TryGetValue(k, out var h) || !h.Fields.TryGetValue("openUntilMs", out var raw) || !long.TryParse(raw, out var until))
                        return RedisResult.Create(0L);
                    if (nowMs >= until)
                    {
                        h.Fields.Remove("openUntilMs");
                        return RedisResult.Create(0L);
                    }
                    return RedisResult.Create(1L);
                }
                if (script.Contains("redis.call('HINCRBY', KEYS[1], 'failures', 1)", StringComparison.Ordinal))
                {
                    var k = keys[0].ToString();
                    var threshold = (long)values[0];
                    var openUntilMs = (long)values[1];
                    var ttlMs = (long)values[2];
                    var err = values[3].ToString();

                    if (!_hashes.TryGetValue(k, out var h))
                    {
                        h = new HashEntryState();
                        _hashes[k] = h;
                    }
                    var prev = h.Fields.TryGetValue("failures", out var rf) && long.TryParse(rf, out var pf) ? pf : 0;
                    var failures = prev + 1;
                    h.Fields["failures"] = failures.ToString(System.Globalization.CultureInfo.InvariantCulture);
                    if (!string.IsNullOrEmpty(err))
                        h.Fields["lastError"] = err;
                    else
                        h.Fields.Remove("lastError");
                    if (failures >= threshold)
                        h.Fields["openUntilMs"] = openUntilMs.ToString(System.Globalization.CultureInfo.InvariantCulture);
                    h.ExpiresAt = _clock().AddMilliseconds(ttlMs);
                    return RedisResult.Create(failures);
                }

                throw new NotSupportedException($"Unexpected Lua script in FakeRedisStore:\n{script}");
            }
        }

        private long IncrementWithTtlLocked(string key, long windowMs)
        {
            if (!_strings.TryGetValue(key, out var e))
            {
                e = new StringEntry { Value = "1", ExpiresAt = _clock().AddMilliseconds(windowMs) };
                _strings[key] = e;
                return 1;
            }
            var next = (long.TryParse(e.Value, out var cur) ? cur : 0) + 1;
            e.Value = next.ToString(System.Globalization.CultureInfo.InvariantCulture);
            return next;
        }

        private long GetPttlLocked(string key)
        {
            if (!_strings.TryGetValue(key, out var e) || e.ExpiresAt is not DateTimeOffset exp)
                return -1;
            return Math.Max(0, (long)Math.Ceiling((exp - _clock()).TotalMilliseconds));
        }

        public class MultiplexerProxy : DispatchProxy
        {
            public IDatabase Database { get; set; } = null!;
            protected override object? Invoke(MethodInfo? targetMethod, object?[]? args)
            {
                if (targetMethod?.Name == nameof(IConnectionMultiplexer.GetDatabase))
                    return Database;
                throw new NotSupportedException($"Unexpected IConnectionMultiplexer call: {targetMethod?.Name}");
            }
        }

        public class DatabaseProxy : DispatchProxy
        {
            public FakeRedisStore Store { get; set; } = null!;
            protected override object? Invoke(MethodInfo? targetMethod, object?[]? args)
            {
                return targetMethod?.Name switch
                {
                    nameof(IDatabase.StringSet) when args is [RedisKey k, RedisValue v, ..] && args.Length == 5
                        => Store.StringSet(k, v, args[2] as TimeSpan?, (When)args[4]!),
                    nameof(IDatabase.StringSet) when args is [RedisKey k, RedisValue v, ..] && args.Length == 6
                        => Store.StringSet(k, v, args[2] as TimeSpan?, (When)args[4]!),
                    nameof(IDatabase.StringSet) => HandleStringSet(args!),
                    nameof(IDatabase.KeyDelete) => Store.KeyDelete((RedisKey)args![0]!),
                    nameof(IDatabase.HashSet) => Store.HashSet((RedisKey)args![0]!, (RedisValue)args[1]!, (RedisValue)args[2]!),
                    nameof(IDatabase.HashDelete) => Store.HashDelete((RedisKey)args![0]!, (RedisValue)args[1]!),
                    nameof(IDatabase.HashGet) when args![1] is RedisValue[] fields => Store.HashGetMany((RedisKey)args[0]!, fields),
                    nameof(IDatabase.HashGet) => Store.HashGet((RedisKey)args![0]!, (RedisValue)args[1]!),
                    nameof(IDatabase.HashGetAll) => Store.HashGetAll((RedisKey)args![0]!),
                    nameof(IDatabase.ScriptEvaluate) => Store.ScriptEvaluate((string)args![0]!, (RedisKey[])args[1]!, (RedisValue[])args[2]!),
                    _ => throw new NotSupportedException($"Unexpected IDatabase call: {targetMethod?.Name} ({args?.Length} args)"),
                };
            }

            private bool HandleStringSet(object?[] args)
            {
                var key = (RedisKey)args[0]!;
                var val = (RedisValue)args[1]!;
                TimeSpan? expiry = args.Length > 2 ? args[2] as TimeSpan? : null;
                var when = args.Length > 3 && args[3] is When w ? w : When.Always;
                return Store.StringSet(key, val, expiry, when);
            }
        }
    }

    private static (Ed25519FederationSigner Signer, string PublicKeyBase64) NewSigner()
    {
        var seed = RandomNumberGenerator.GetBytes(32);
        var signer = new Ed25519FederationSigner(seed);
        return (signer, Convert.ToBase64String(signer.PublicKey));
    }

    [Fact]
    public void NonceCache_BlocksReplayAcrossReplicas_AndHashesKeys()
    {
        var now = new DateTimeOffset(2026, 12, 24, 0, 0, 0, TimeSpan.Zero);
        var store = new FakeRedisStore(() => now);
        var mux = store.CreateMultiplexer();

        var replicaA = new RedisS2SNonceCache(mux);
        var replicaB = new RedisS2SNonceCache(mux);

        var rawOrigin = "peer-alpha.example";
        var rawNonce = "super-unique-nonce-123456";

        Assert.Equal(S2SNonceRecordStatus.Recorded, replicaA.Record(rawOrigin, rawNonce, now, TimeSpan.FromMinutes(2)));
        Assert.Equal(S2SNonceRecordStatus.Replay, replicaB.Record(rawOrigin, rawNonce, now, TimeSpan.FromMinutes(2)));
        Assert.False(replicaB.TryRecord(rawOrigin.ToUpperInvariant(), rawNonce, now, TimeSpan.FromMinutes(2)));

        // Different origin with same nonce is allowed
        Assert.True(replicaB.TryRecord("peer-beta.example", rawNonce, now, TimeSpan.FromMinutes(2)));

        // Redis keys never leak raw origin domain or nonce strings
        var keys = store.AllStringKeys();
        Assert.Equal(2, keys.Count);
        foreach (var k in keys)
        {
            Assert.StartsWith("gdot:fed:nonce:", k);
            Assert.DoesNotContain(rawOrigin, k, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain(rawNonce, k, StringComparison.Ordinal);
        }

        // After TTL expires, the nonce can be recorded again
        now = now.AddMinutes(3);
        Assert.True(replicaB.TryRecord(rawOrigin, rawNonce, now, TimeSpan.FromMinutes(2)));
    }

    [Fact]
    public void NonceCache_FailsClosedOnRedisOutage_AndVerifierReturns503()
    {
        var now = new DateTimeOffset(2026, 12, 24, 0, 0, 0, TimeSpan.Zero);
        var store = new FakeRedisStore(() => now)
        {
            ThrowOnCall = new RedisConnectionException(ConnectionFailureType.UnableToConnect, "Redis down"),
        };
        var mux = store.CreateMultiplexer();
        var cache = new RedisS2SNonceCache(mux);

        Assert.Equal(S2SNonceRecordStatus.Unavailable, cache.Record("peer-a.example", "nonce-00000001", now, TimeSpan.FromMinutes(2)));
        Assert.False(cache.TryRecord("peer-a.example", "nonce-00000001", now, TimeSpan.FromMinutes(2)));

        var (peerSigner, peerPub) = NewSigner();
        var opts = new FederationOptions
        {
            Enabled = true,
            ServerDomain = "local.example",
            ClockSkewSeconds = 60,
            Peers = [new FederationPeerConfig { Domain = "peer-a.example", Enabled = true, PublicKeyBase64 = peerPub, BaseUrl = "https://peer-a.example" }],
        };
        var verifier = new S2SRequestVerifier(
            new FederationPeerRegistry(new MutableOptionsMonitor<FederationOptions>(opts)),
            cache,
            new RedisPeerRateLimiter(mux),
            () => now);

        var body = "{}"u8.ToArray();
        var signed = S2SRequestSigner.Sign(peerSigner, "POST", "/v1/s2s/messages", body, "peer-a.example", "local.example", now, "nonce-00000002");
        var result = verifier.Verify(
            opts, "POST", "/v1/s2s/messages", body,
            signed.OriginDomain, signed.DestinationDomain, signed.TimestampMs.ToString(), signed.Nonce, signed.SignatureBase64);

        Assert.False(result.IsValid);
        Assert.Equal(503, result.HttpStatusCode);
        Assert.Equal("NONCE_CACHE_UNAVAILABLE", result.ErrorCode);

        // Once Redis recovers, the request succeeds and a subsequent replay returns 401 NONCE_REPLAY
        store.ThrowOnCall = null;
        var ok = verifier.Verify(
            opts, "POST", "/v1/s2s/messages", body,
            signed.OriginDomain, signed.DestinationDomain, signed.TimestampMs.ToString(), signed.Nonce, signed.SignatureBase64);
        Assert.True(ok.IsValid);

        var replay = verifier.Verify(
            opts, "POST", "/v1/s2s/messages", body,
            signed.OriginDomain, signed.DestinationDomain, signed.TimestampMs.ToString(), signed.Nonce, signed.SignatureBase64);
        Assert.False(replay.IsValid);
        Assert.Equal(401, replay.HttpStatusCode);
        Assert.Equal("NONCE_REPLAY", replay.ErrorCode);
    }

    [Fact]
    public void PeerRateLimiter_EnforcesGlobalLimitAcrossReplicas_AndFallsBackLocally()
    {
        var now = new DateTimeOffset(2026, 12, 24, 0, 0, 0, TimeSpan.Zero);
        var store = new FakeRedisStore(() => now);
        var mux = store.CreateMultiplexer();

        var replicaA = new RedisPeerRateLimiter(mux);
        var replicaB = new RedisPeerRateLimiter(mux);

        Assert.True(replicaA.TryAcquire("peer.example", maxPerMinute: 5, now));
        Assert.True(replicaA.TryAcquire("peer.example", maxPerMinute: 5, now));
        Assert.True(replicaA.TryAcquire("peer.example", maxPerMinute: 5, now));
        Assert.True(replicaB.TryAcquire("peer.example", maxPerMinute: 5, now));
        Assert.True(replicaB.TryAcquire("peer.example", maxPerMinute: 5, now));
        Assert.False(replicaA.TryAcquire("peer.example", maxPerMinute: 5, now));
        Assert.False(replicaB.TryAcquire("peer.example", maxPerMinute: 5, now));

        // Next window resets counter
        now = now.AddMinutes(1);
        Assert.True(replicaB.TryAcquire("peer.example", maxPerMinute: 5, now));

        // Mesh limiters stay isolated by scope
        var meshA = new RedisMeshRateLimiters(mux);
        var meshB = new RedisMeshRateLimiters(mux);
        Assert.True(meshA.Relay.TryAcquire("peer.example", maxPerMinute: 2, now));
        Assert.True(meshB.Relay.TryAcquire("peer.example", maxPerMinute: 2, now));
        Assert.False(meshA.Relay.TryAcquire("peer.example", maxPerMinute: 2, now));
        Assert.True(meshA.Routes.TryAcquire("peer.example", maxPerMinute: 2, now));
        Assert.True(meshB.Routes.TryAcquire("peer.example", maxPerMinute: 2, now));
        Assert.False(meshB.Routes.TryAcquire("peer.example", maxPerMinute: 2, now));

        // On Redis outage, falls back to local in-memory limiter (never silently disabled)
        var outStore = new FakeRedisStore(() => now)
        {
            ThrowOnCall = new RedisConnectionException(ConnectionFailureType.InternalFailure, "boom"),
        };
        var fallbackLimiter = new RedisPeerRateLimiter(outStore.CreateMultiplexer());
        Assert.True(fallbackLimiter.TryAcquire("peer.example", maxPerMinute: 2, now));
        Assert.True(fallbackLimiter.TryAcquire("peer.example", maxPerMinute: 2, now));
        Assert.False(fallbackLimiter.TryAcquire("peer.example", maxPerMinute: 2, now));
    }

    [Fact]
    public void DevicePeerRateLimiter_EnforcesGlobalAndAtomicMultiPeerLimits_AndFallsBack()
    {
        var clock = new ManualTimeProvider(new DateTimeOffset(2026, 12, 24, 0, 0, 0, TimeSpan.Zero));
        var store = new FakeRedisStore(() => clock.GetUtcNow());
        var mux = store.CreateMultiplexer();
        var opts = new MutableOptionsMonitor<FederationOptions>(new FederationOptions
        {
            PerDevicePerPeerSendPerMinute = 2,
            DevicePeerRateLimitWindowSeconds = 60,
        });

        var replicaA = new RedisFederationDevicePeerRateLimiter(mux, opts, clock);
        var replicaB = new RedisFederationDevicePeerRateLimiter(mux, opts, clock);
        var deviceId = Guid.NewGuid();

        // Single-peer global cap (1 on A + 1 on B = 2, 3rd denied)
        Assert.True(replicaA.TryAcquire(deviceId, "peer-a.example", FederationRateLimitCategory.Send).Allowed);
        Assert.True(replicaB.TryAcquire(deviceId, "peer-a.example", FederationRateLimitCategory.Send).Allowed);
        var denied = replicaA.TryAcquire(deviceId, "peer-a.example", FederationRateLimitCategory.Send);
        Assert.False(denied.Allowed);
        Assert.True(denied.RetryAfterSeconds >= 1);
        Assert.Equal(2, denied.Limit);

        // Verify {deviceId} hash tag for Redis Cluster slot locality
        Assert.Contains(store.AllStringKeys(), k => k.Contains($"{{{deviceId:N}}}", StringComparison.Ordinal));

        // Multi-peer atomic check: peer-a is already exhausted, so peer-b MUST NOT be charged
        var multiDenied = replicaB.TryAcquireAll(
            deviceId,
            ["peer-b.example", "peer-a.example"],
            FederationRateLimitCategory.Send,
            out var limitedDomain);
        Assert.False(multiDenied.Allowed);
        Assert.Equal("peer-a.example", limitedDomain);

        // peer-b still has its full budget of 2
        Assert.True(replicaA.TryAcquire(deviceId, "peer-b.example", FederationRateLimitCategory.Send).Allowed);
        Assert.True(replicaB.TryAcquire(deviceId, "peer-b.example", FederationRateLimitCategory.Send).Allowed);
        Assert.False(replicaA.TryAcquire(deviceId, "peer-b.example", FederationRateLimitCategory.Send).Allowed);

        // Redis error falls back cleanly to local in-memory limiter
        store.ThrowOnCall = new TimeoutException("Redis timed out");
        var otherDevice = Guid.NewGuid();
        Assert.True(replicaA.TryAcquire(otherDevice, "peer-c.example", FederationRateLimitCategory.Send).Allowed);
        Assert.True(replicaA.TryAcquire(otherDevice, "peer-c.example", FederationRateLimitCategory.Send).Allowed);
        Assert.False(replicaA.TryAcquire(otherDevice, "peer-c.example", FederationRateLimitCategory.Send).Allowed);
    }

    [Fact]
    public void PeerCircuitBreaker_SharesFailuresOpenHalfOpenAndResetAcrossReplicas()
    {
        var now = new DateTimeOffset(2026, 12, 24, 0, 0, 0, TimeSpan.Zero);
        var store = new FakeRedisStore(() => now);
        var mux = store.CreateMultiplexer();

        var replicaA = new RedisPeerCircuitBreaker(mux, failureThreshold: 3, openDuration: TimeSpan.FromSeconds(30), clock: () => now);
        var replicaB = new RedisPeerCircuitBreaker(mux, failureThreshold: 3, openDuration: TimeSpan.FromSeconds(30), clock: () => now);

        replicaA.RecordFailure("dead.example", "HTTP 502");
        replicaA.RecordFailure("dead.example", "HTTP 502");
        Assert.False(replicaB.IsOpen("dead.example"));

        // 3rd failure from replica B trips open for BOTH replicas
        var longErr = new string('x', 400);
        replicaB.RecordFailure("dead.example", longErr);
        Assert.True(replicaA.IsOpen("dead.example"));
        Assert.True(replicaB.IsOpen("dead.example"));

        var snap = replicaA.GetSnapshot("dead.example");
        Assert.Equal("open", snap.State);
        Assert.Equal(3, snap.ConsecutiveFailures);
        Assert.NotNull(snap.LastError);
        Assert.Equal(256, snap.LastError!.Length);

        // After openDuration, half-open allows probe
        now = now.AddSeconds(31);
        Assert.False(replicaA.IsOpen("dead.example"));

        // Success on B clears state globally on A
        replicaB.RecordSuccess("dead.example");
        var resetSnap = replicaA.GetSnapshot("dead.example");
        Assert.Equal("closed", resetSnap.State);
        Assert.Equal(0, resetSnap.ConsecutiveFailures);

        // Redis outage falls back to local breaker
        store.ThrowOnCall = new RedisConnectionException(ConnectionFailureType.SocketFailure, "lost socket");
        replicaA.RecordFailure("local-fallback.example", "err");
        replicaA.RecordFailure("local-fallback.example", "err");
        replicaA.RecordFailure("local-fallback.example", "err");
        Assert.True(replicaA.IsOpen("local-fallback.example"));
    }

    [Fact]
    public void MeshRoutingTable_SyncsAcrossReplicas_CachesReads_HandlesWithdrawalsAndCircuitTrips()
    {
        var now = new DateTimeOffset(2026, 12, 24, 0, 0, 0, TimeSpan.Zero);
        var store = new FakeRedisStore(() => now);
        var mux = store.CreateMultiplexer();

        var (relay1Signer, relay1Pub) = NewSigner();
        var (relay2Signer, relay2Pub) = NewSigner();

        var opts = new MutableOptionsMonitor<FederationOptions>(new FederationOptions
        {
            Enabled = true,
            ServerDomain = "origin.example",
            CircuitBreakerFailureThreshold = 2,
            Relay = new FederationRelayOptions
            {
                Enabled = true,
                DefaultMaxHops = 3,
                RouteTtlSeconds = 300,
                RouteCircuitOpenSeconds = 60,
                BlackHoleThreshold = 2,
                BlackHoleGraceSeconds = 10,
            },
            Peers =
            [
                new FederationPeerConfig { Domain = "r1.example", Enabled = true, AllowRelayTransit = true, PublicKeyBase64 = relay1Pub, BaseUrl = "https://r1.example" },
                new FederationPeerConfig { Domain = "r2.example", Enabled = true, AllowRelayTransit = true, PublicKeyBase64 = relay2Pub, BaseUrl = "https://r2.example" },
            ],
        });
        var registry = new FederationPeerRegistry(opts);
        var breaker = new RedisPeerCircuitBreaker(mux, failureThreshold: 2, clock: () => now);

        var tableA = new RedisMeshRoutingTable(mux, opts, registry, breaker, () => now, refreshInterval: TimeSpan.FromSeconds(2));
        var tableB = new RedisMeshRoutingTable(mux, opts, registry, breaker, () => now, refreshInterval: TimeSpan.FromSeconds(2));

        // Prime replica B's cache (empty)
        Assert.Empty(tableB.GetRoutesSnapshot("dest.example", now));
        var readsAfterPrime = store.HashGetAllCount;
        Assert.Equal(1, readsAfterPrime);

        // Replica A learns route from r1.example (2 hops) and from r2.example (3 hops)
        var annR1 = RelayEnvelopeCrypto.SignRouteAnnouncement(
            relay1Signer,
            "r1.example",
            [new S2SRouteEntryDto("dest.example", 1, ["r1.example", "dest.example"])],
            TimeSpan.FromMinutes(5),
            now);
        var annR2 = RelayEnvelopeCrypto.SignRouteAnnouncement(
            relay2Signer,
            "r2.example",
            [new S2SRouteEntryDto("dest.example", 2, ["r2.example", "mid.example", "dest.example"])],
            TimeSpan.FromMinutes(5),
            now);
        Assert.True(tableA.MergeAnnouncement(annR1, "r1.example", now).Accepted);
        Assert.True(tableA.MergeAnnouncement(annR2, "r2.example", now).Accepted);

        // Within refreshInterval, replica B serves cached RAM snapshot without hitting Redis
        now = now.AddSeconds(1);
        Assert.Empty(tableB.GetRoutesSnapshot("dest.example", now));
        Assert.Equal(readsAfterPrime, store.HashGetAllCount);

        // After refreshInterval, replica B sees both routes and prefers lowest-hop r1.example
        now = now.AddSeconds(2);
        var candidates = tableB.SelectRelayCandidates("dest.example", maxCandidates: 2, now: now);
        Assert.Equal(["r1.example", "r2.example"], candidates);
        Assert.Equal(readsAfterPrime + 1, store.HashGetAllCount);

        // Route failures across A and B trip r1.example open globally; B routes via r2.example
        tableA.RecordRouteFailure("dest.example", "r1.example", "timeout", now);
        tableB.RecordRouteFailure("dest.example", "r1.example", "timeout", now);
        Assert.True(tableA.IsRouteCircuitOpen("dest.example", "r1.example", now));
        Assert.True(tableB.IsRouteCircuitOpen("dest.example", "r1.example", now));
        Assert.Equal(["r2.example"], tableB.SelectRelayCandidates("dest.example", maxCandidates: 2, now: now));

        // Success clears the shared circuit breaker
        tableA.RecordRouteSuccess("dest.example", "r1.example", now);
        Assert.False(tableB.IsRouteCircuitOpen("dest.example", "r1.example", now));

        // Withdrawing r1.example removes ONLY r1's routes; r2.example remains intact
        var withdrawR1 = RelayEnvelopeCrypto.SignRouteAnnouncement(
            relay1Signer, "r1.example", Array.Empty<S2SRouteEntryDto>(), TimeSpan.FromMinutes(5), now);
        Assert.True(tableA.MergeAnnouncement(withdrawR1, "r1.example", now).Accepted);
        tableB.ForceRefresh(now);
        var remaining = tableB.GetRoutesSnapshot("dest.example", now);
        Assert.Single(remaining);
        Assert.Equal("r2.example", remaining[0].NextHopDomain);

        // Black-hole receipt sweep on A propagates open route circuit for r2.example to B
        tableA.RecordRelayAccepted("dest.example", "r2.example", Guid.NewGuid(), now);
        tableA.RecordRelayAccepted("dest.example", "r2.example", Guid.NewGuid(), now);
        now = now.AddSeconds(15);
        Assert.Equal(1, tableA.SweepExpiredReceipts(now));
        Assert.True(tableB.IsRouteCircuitOpen("dest.example", "r2.example", now));

        // On Redis outage, cached snapshot continues serving without throwing
        store.ThrowOnCall = new RedisConnectionException(ConnectionFailureType.UnableToConnect, "down");
        now = now.AddSeconds(5);
        Assert.Single(tableB.GetRoutesSnapshot("dest.example", now));

        // After route TTL expiry and Redis recovery, expired routes are pruned cleanly
        store.ThrowOnCall = null;
        now = now.AddMinutes(10);
        Assert.Empty(tableB.GetRoutesSnapshot("dest.example", now));
        Assert.Empty(store.HashSnapshot("gdot:fed:mesh:routes"));
    }

    [Fact]
    public void DependencyInjection_UsesInMemoryWithoutRedis_AndRedisWithMultiplexer()
    {
        var fedOpts = new FederationOptions
        {
            Enabled = true,
            ServerDomain = "local.example",
            CircuitBreakerFailureThreshold = 4,
            CircuitBreakerOpenSeconds = 45,
        };

        // Without Redis -> in-memory implementations
        var localServices = new ServiceCollection();
        localServices.AddSingleton<IOptionsMonitor<FederationOptions>>(new MutableOptionsMonitor<FederationOptions>(fedOpts));
        localServices.AddSingleton<IFederationPeerRegistry, FederationPeerRegistry>();
        localServices.AddFederationState(fedOpts);
        using (var sp = localServices.BuildServiceProvider())
        {
            Assert.IsType<BoundedS2SNonceCache>(sp.GetRequiredService<IS2SNonceCache>());
            Assert.IsType<PeerRateLimiter>(sp.GetRequiredService<IPeerRateLimiter>());
            Assert.IsType<FederationDevicePeerRateLimiter>(sp.GetRequiredService<IFederationDevicePeerRateLimiter>());
            Assert.IsType<PeerCircuitBreaker>(sp.GetRequiredService<IPeerCircuitBreaker>());
            Assert.IsType<MeshRateLimiters>(sp.GetRequiredService<IMeshRateLimiters>());
            Assert.IsType<MeshRoutingTable>(sp.GetRequiredService<IMeshRoutingTable>());
        }

        // With IConnectionMultiplexer -> all 6 Redis-backed implementations
        var store = new FakeRedisStore();
        var redisServices = new ServiceCollection();
        redisServices.AddSingleton<IOptionsMonitor<FederationOptions>>(new MutableOptionsMonitor<FederationOptions>(fedOpts));
        redisServices.AddSingleton<IFederationPeerRegistry, FederationPeerRegistry>();
        redisServices.AddSingleton<IConnectionMultiplexer>(store.CreateMultiplexer());
        redisServices.AddFederationState(fedOpts);
        using (var sp = redisServices.BuildServiceProvider())
        {
            Assert.IsType<RedisS2SNonceCache>(sp.GetRequiredService<IS2SNonceCache>());
            Assert.IsType<RedisPeerRateLimiter>(sp.GetRequiredService<IPeerRateLimiter>());
            Assert.IsType<RedisFederationDevicePeerRateLimiter>(sp.GetRequiredService<IFederationDevicePeerRateLimiter>());
            Assert.IsType<RedisPeerCircuitBreaker>(sp.GetRequiredService<IPeerCircuitBreaker>());
            Assert.IsType<RedisMeshRateLimiters>(sp.GetRequiredService<IMeshRateLimiters>());
            Assert.IsType<RedisMeshRoutingTable>(sp.GetRequiredService<IMeshRoutingTable>());
        }

        Assert.False(new FederationOptions { RedisConnectionString = "   " }.HasRedisState);
        Assert.True(new FederationOptions { RedisConnectionString = "127.0.0.1:6379" }.HasRedisState);
    }

    [Fact]
    public void TwoVerifierReplicas_BlockCrossReplicaReplay_AndEnforceGlobalPeerRateLimit()
    {
        var now = new DateTimeOffset(2026, 12, 24, 0, 0, 0, TimeSpan.Zero);
        var store = new FakeRedisStore(() => now);
        var mux = store.CreateMultiplexer();

        var (peerSigner, peerPub) = NewSigner();
        var opts = new FederationOptions
        {
            Enabled = true,
            ServerDomain = "local.example",
            ClockSkewSeconds = 60,
            DefaultPeerRateLimitPerMinute = 2,
            Peers = [new FederationPeerConfig { Domain = "peer-x.example", Enabled = true, PublicKeyBase64 = peerPub, BaseUrl = "https://peer-x.example" }],
        };
        var registry = new FederationPeerRegistry(new MutableOptionsMonitor<FederationOptions>(opts));

        var verifierA = new S2SRequestVerifier(registry, new RedisS2SNonceCache(mux), new RedisPeerRateLimiter(mux), () => now);
        var verifierB = new S2SRequestVerifier(registry, new RedisS2SNonceCache(mux), new RedisPeerRateLimiter(mux), () => now);

        var body = "{}"u8.ToArray();
        var s1 = S2SRequestSigner.Sign(peerSigner, "POST", "/v1/s2s/messages", body, "peer-x.example", "local.example", now, "nonce-cross-0001");
        Assert.True(verifierA.Verify(opts, "POST", "/v1/s2s/messages", body, s1.OriginDomain, s1.DestinationDomain, s1.TimestampMs.ToString(), s1.Nonce, s1.SignatureBase64).IsValid);

        // Replaying s1 on replica B must fail with 401 NONCE_REPLAY
        var replayB = verifierB.Verify(opts, "POST", "/v1/s2s/messages", body, s1.OriginDomain, s1.DestinationDomain, s1.TimestampMs.ToString(), s1.Nonce, s1.SignatureBase64);
        Assert.False(replayB.IsValid);
        Assert.Equal(401, replayB.HttpStatusCode);
        Assert.Equal("NONCE_REPLAY", replayB.ErrorCode);

        // 2nd distinct signed request on replica B consumes the global quota (2/2)
        var s2 = S2SRequestSigner.Sign(peerSigner, "POST", "/v1/s2s/messages", body, "peer-x.example", "local.example", now, "nonce-cross-0002");
        Assert.True(verifierB.Verify(opts, "POST", "/v1/s2s/messages", body, s2.OriginDomain, s2.DestinationDomain, s2.TimestampMs.ToString(), s2.Nonce, s2.SignatureBase64).IsValid);

        // 3rd distinct signed request on replica A must be rate-limited globally (429 PEER_RATE_LIMITED)
        var s3 = S2SRequestSigner.Sign(peerSigner, "POST", "/v1/s2s/messages", body, "peer-x.example", "local.example", now, "nonce-cross-0003");
        var limited = verifierA.Verify(opts, "POST", "/v1/s2s/messages", body, s3.OriginDomain, s3.DestinationDomain, s3.TimestampMs.ToString(), s3.Nonce, s3.SignatureBase64);
        Assert.False(limited.IsValid);
        Assert.Equal(429, limited.HttpStatusCode);
        Assert.Equal("PEER_RATE_LIMITED", limited.ErrorCode);
    }

    [Fact]
    public void DevicePeerRateLimiter_TryAcquireAll_HandlesEmptyAndSingleDomain()
    {
        var clock = new ManualTimeProvider(new DateTimeOffset(2026, 12, 24, 0, 0, 0, TimeSpan.Zero));
        var store = new FakeRedisStore(() => clock.GetUtcNow());
        var mux = store.CreateMultiplexer();
        var opts = new MutableOptionsMonitor<FederationOptions>(new FederationOptions
        {
            PerDevicePerPeerLookupPerMinute = 1,
            DevicePeerRateLimitWindowSeconds = 60,
        });
        var limiter = new RedisFederationDevicePeerRateLimiter(mux, opts, clock);
        var deviceId = Guid.NewGuid();

        Assert.True(limiter.TryAcquireAll(deviceId, Array.Empty<string>(), FederationRateLimitCategory.Lookup, out var emptyLimited).Allowed);
        Assert.Null(emptyLimited);

        Assert.True(limiter.TryAcquireAll(deviceId, ["single.example"], FederationRateLimitCategory.Lookup, out var firstLimited).Allowed);
        Assert.Null(firstLimited);

        var second = limiter.TryAcquireAll(deviceId, ["single.example"], FederationRateLimitCategory.Lookup, out var secondLimited);
        Assert.False(second.Allowed);
        Assert.Equal("single.example", secondLimited);
    }

    [Fact]
    public void CircuitBreaker_IgnoresInvalidRedisState_AndHandlesZeroLimitRateLimiters()
    {
        var now = new DateTimeOffset(2026, 12, 24, 0, 0, 0, TimeSpan.Zero);
        var store = new FakeRedisStore(() => now);
        var mux = store.CreateMultiplexer();

        // Zero or negative limit disables rate limiting without hitting Redis
        var peerLimiter = new RedisPeerRateLimiter(mux);
        Assert.True(peerLimiter.TryAcquire("any.example", 0, now));
        Assert.Empty(store.AllStringKeys());

        // Unknown peer circuit breaker is closed with 0 failures
        var cb = new RedisPeerCircuitBreaker(mux, failureThreshold: 3, openDuration: TimeSpan.FromSeconds(30), clock: () => now);
        var snap = cb.GetSnapshot("fresh.example");
        Assert.Equal("closed", snap.State);
        Assert.Equal(0, snap.ConsecutiveFailures);
        Assert.Null(snap.OpenedUntil);
        Assert.Null(snap.LastError);
    }

    [Fact]
    public async Task LiveRedis_ExecutesAllLuaScriptsAndCrossReplicaFlows()
    {
        var redisBin = new[] { "/opt/homebrew/bin/redis-server", "/usr/local/bin/redis-server", "/usr/bin/redis-server" }
            .FirstOrDefault(File.Exists);
        if (redisBin is null)
            return;

        // Allocate an ephemeral loopback port
        int port;
        using (var listener = new TcpListener(IPAddress.Loopback, 0))
        {
            listener.Start();
            port = ((IPEndPoint)listener.LocalEndpoint).Port;
        }

        var psi = new ProcessStartInfo
        {
            FileName = redisBin,
            Arguments = $"--bind 127.0.0.1 --port {port} --save \"\" --appendonly no --protected-mode yes --daemonize no",
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true,
        };

        using var proc = Process.Start(psi) ?? throw new InvalidOperationException("Failed to start throwaway redis-server.");
        try
        {
            var connOpts = ConfigurationOptions.Parse($"127.0.0.1:{port},abortConnect=false,connectTimeout=2000");
            using var mux = await ConnectionMultiplexer.ConnectAsync(connOpts);

            var deadline = DateTimeOffset.UtcNow.AddSeconds(5);
            while (!mux.IsConnected && DateTimeOffset.UtcNow < deadline)
                await Task.Delay(50);
            Assert.True(mux.IsConnected, "Throwaway redis-server did not become ready in time.");

            var prefix = $"gdot:test:{Guid.NewGuid():N}:";
            var now = DateTimeOffset.UtcNow;

            // 1. Nonce cache SET NX PX
            var nonceA = new RedisS2SNonceCache(mux, keyPrefix: prefix);
            var nonceB = new RedisS2SNonceCache(mux, keyPrefix: prefix);
            Assert.Equal(S2SNonceRecordStatus.Recorded, nonceA.Record("alpha.test", "live-nonce-123456", now, TimeSpan.FromSeconds(30)));
            Assert.Equal(S2SNonceRecordStatus.Replay, nonceB.Record("alpha.test", "live-nonce-123456", now, TimeSpan.FromSeconds(30)));

            // 2. Peer rate limiter Lua INCR + PEXPIRE
            var rlA = new RedisPeerRateLimiter(mux, scope: "peer", keyPrefix: prefix);
            var rlB = new RedisPeerRateLimiter(mux, scope: "peer", keyPrefix: prefix);
            Assert.True(rlA.TryAcquire("alpha.test", 2, now));
            Assert.True(rlB.TryAcquire("alpha.test", 2, now));
            Assert.False(rlA.TryAcquire("alpha.test", 2, now));

            // 3. Device-peer single + atomic multi-peer Lua scripts
            var opts = new MutableOptionsMonitor<FederationOptions>(new FederationOptions
            {
                PerDevicePerPeerSendPerMinute = 2,
                DevicePeerRateLimitWindowSeconds = 60,
            });
            var dpA = new RedisFederationDevicePeerRateLimiter(mux, opts, keyPrefix: prefix);
            var dpB = new RedisFederationDevicePeerRateLimiter(mux, opts, keyPrefix: prefix);
            var dev = Guid.NewGuid();
            Assert.True(dpA.TryAcquire(dev, "p1.test", FederationRateLimitCategory.Send).Allowed);
            Assert.True(dpB.TryAcquire(dev, "p1.test", FederationRateLimitCategory.Send).Allowed);
            Assert.False(dpA.TryAcquire(dev, "p1.test", FederationRateLimitCategory.Send).Allowed);

            // Multi-peer must not charge p2 when p1 is exhausted
            var multi = dpB.TryAcquireAll(dev, ["p2.test", "p1.test"], FederationRateLimitCategory.Send, out var limited);
            Assert.False(multi.Allowed);
            Assert.Equal("p1.test", limited);
            Assert.True(dpA.TryAcquire(dev, "p2.test", FederationRateLimitCategory.Send).Allowed);
            Assert.True(dpB.TryAcquire(dev, "p2.test", FederationRateLimitCategory.Send).Allowed);
            Assert.False(dpA.TryAcquire(dev, "p2.test", FederationRateLimitCategory.Send).Allowed);

            // 4. Circuit breaker Lua scripts
            var cbA = new RedisPeerCircuitBreaker(mux, failureThreshold: 2, openDuration: TimeSpan.FromSeconds(10), clock: () => now, keyPrefix: prefix);
            var cbB = new RedisPeerCircuitBreaker(mux, failureThreshold: 2, openDuration: TimeSpan.FromSeconds(10), clock: () => now, keyPrefix: prefix);
            cbA.RecordFailure("down.test", "HTTP 503");
            Assert.False(cbB.IsOpen("down.test"));
            cbB.RecordFailure("down.test", "HTTP 503");
            Assert.True(cbA.IsOpen("down.test"));
            Assert.True(cbB.IsOpen("down.test"));
            cbB.RecordSuccess("down.test");
            Assert.False(cbA.IsOpen("down.test"));

            // 5. Mesh routing table sync
            var (r1Signer, r1Pub) = NewSigner();
            var fedOpts = new MutableOptionsMonitor<FederationOptions>(new FederationOptions
            {
                Enabled = true,
                ServerDomain = "origin.test",
                CircuitBreakerFailureThreshold = 2,
                Relay = new FederationRelayOptions { Enabled = true, DefaultMaxHops = 3, RouteTtlSeconds = 300, RouteCircuitOpenSeconds = 60 },
                Peers = [new FederationPeerConfig { Domain = "r1.test", Enabled = true, AllowRelayTransit = true, PublicKeyBase64 = r1Pub, BaseUrl = "https://r1.test" }],
            });
            var reg = new FederationPeerRegistry(fedOpts);
            var mtA = new RedisMeshRoutingTable(mux, fedOpts, reg, cbA, () => now, keyPrefix: prefix);
            var mtB = new RedisMeshRoutingTable(mux, fedOpts, reg, cbB, () => now, keyPrefix: prefix);
            var ann = RelayEnvelopeCrypto.SignRouteAnnouncement(
                r1Signer, "r1.test", [new S2SRouteEntryDto("dest.test", 1, ["r1.test", "dest.test"])], TimeSpan.FromMinutes(5), now);
            Assert.True(mtA.MergeAnnouncement(ann, "r1.test", now).Accepted);
            mtB.ForceRefresh(now);
            Assert.Equal(["r1.test"], mtB.SelectRelayCandidates("dest.test", now: now));
        }
        finally
        {
            try
            {
                if (!proc.HasExited)
                {
                    proc.Kill(entireProcessTree: true);
                    proc.WaitForExit(3000);
                }
            }
            catch
            {
                // Ignore cleanup races on test teardown.
            }
        }
    }
}
