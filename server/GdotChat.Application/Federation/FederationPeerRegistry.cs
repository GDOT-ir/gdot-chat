using System.Collections.Concurrent;
using GdotChat.Application.Options;
using Microsoft.Extensions.Options;

namespace GdotChat.Application.Federation;

public interface IFederationPeerRegistry
{
    FederationPeerConfig? GetEnabledPeer(string domain);
    IReadOnlyList<FederationPeerConfig> GetEnabledPeers();
    bool IsPeerEnabled(string domain);
    void RevokePeer(string domain);
    void RestorePeer(string domain);
}

/// <summary>
/// Resolves allow-listed federated peers from <see cref="FederationOptions"/> and supports
/// instant runtime revocation without restarting the server.
/// </summary>
public sealed class FederationPeerRegistry : IFederationPeerRegistry
{
    private readonly IOptionsMonitor<FederationOptions> _options;
    private readonly ConcurrentDictionary<string, byte> _revokedDomains = new(StringComparer.Ordinal);

    public FederationPeerRegistry(IOptionsMonitor<FederationOptions> options)
    {
        _options = options;
    }

    public FederationPeerConfig? GetEnabledPeer(string domain)
    {
        if (!FederationDomain.TryNormalize(domain, out var normalized))
            return null;

        if (_revokedDomains.ContainsKey(normalized))
            return null;

        var opts = _options.CurrentValue;
        if (!opts.Enabled)
            return null;

        foreach (var peer in opts.Peers)
        {
            if (!peer.Enabled) continue;
            if (FederationDomain.TryNormalize(peer.Domain, out var peerDom) &&
                string.Equals(peerDom, normalized, StringComparison.Ordinal))
            {
                return peer;
            }
        }

        return null;
    }

    public IReadOnlyList<FederationPeerConfig> GetEnabledPeers()
    {
        var opts = _options.CurrentValue;
        if (!opts.Enabled)
            return Array.Empty<FederationPeerConfig>();

        var result = new List<FederationPeerConfig>();
        foreach (var peer in opts.Peers)
        {
            if (!peer.Enabled) continue;
            if (FederationDomain.TryNormalize(peer.Domain, out var peerDom) &&
                !_revokedDomains.ContainsKey(peerDom))
            {
                result.Add(peer);
            }
        }
        return result;
    }

    public bool IsPeerEnabled(string domain) => GetEnabledPeer(domain) is not null;

    public void RevokePeer(string domain)
    {
        if (FederationDomain.TryNormalize(domain, out var normalized))
            _revokedDomains[normalized] = 1;
    }

    public void RestorePeer(string domain)
    {
        if (FederationDomain.TryNormalize(domain, out var normalized))
            _revokedDomains.TryRemove(normalized, out _);
    }
}

public interface IPeerRateLimiter
{
    bool TryAcquire(string peerDomain, int maxPerMinute, DateTimeOffset? now = null);
}

public interface IPeerCircuitBreaker
{
    bool IsOpen(string peerDomain);
    void RecordSuccess(string peerDomain);
    void RecordFailure(string peerDomain, string? error = null);
    (string State, int ConsecutiveFailures, DateTimeOffset? OpenedUntil, string? LastError) GetSnapshot(string peerDomain);
}

/// <summary>
/// Thread-safe per-peer 1-minute sliding window rate limiter.
/// </summary>
public sealed class PeerRateLimiter : IPeerRateLimiter
{
    private readonly ConcurrentDictionary<string, Queue<DateTimeOffset>> _windows = new(StringComparer.Ordinal);

    public bool TryAcquire(string peerDomain, int maxPerMinute, DateTimeOffset? now = null)
    {
        if (maxPerMinute <= 0) return true;
        var ts = now ?? DateTimeOffset.UtcNow;
        var cutoff = ts.AddMinutes(-1);
        var queue = _windows.GetOrAdd(peerDomain, _ => new Queue<DateTimeOffset>());

        lock (queue)
        {
            while (queue.Count > 0 && queue.Peek() <= cutoff)
                queue.Dequeue();

            if (queue.Count >= maxPerMinute)
                return false;

            queue.Enqueue(ts);
            return true;
        }
    }
}

/// <summary>
/// Thread-safe per-peer circuit breaker so an unreachable or hostile peer never blocks local traffic.
/// </summary>
public sealed class PeerCircuitBreaker : IPeerCircuitBreaker
{
    private sealed class PeerState
    {
        public int ConsecutiveFailures;
        public DateTimeOffset? OpenedUntil;
        public string? LastError;
    }

    private readonly ConcurrentDictionary<string, PeerState> _states = new(StringComparer.Ordinal);
    private readonly int _failureThreshold;
    private readonly TimeSpan _openDuration;
    private readonly Func<DateTimeOffset> _clock;

    public PeerCircuitBreaker(
        int failureThreshold = 5,
        TimeSpan? openDuration = null,
        Func<DateTimeOffset>? clock = null)
    {
        _failureThreshold = Math.Max(1, failureThreshold);
        _openDuration = openDuration ?? TimeSpan.FromSeconds(60);
        _clock = clock ?? (() => DateTimeOffset.UtcNow);
    }

    public bool IsOpen(string peerDomain)
    {
        if (!_states.TryGetValue(peerDomain, out var state))
            return false;

        lock (state)
        {
            if (state.OpenedUntil is null) return false;
            if (_clock() >= state.OpenedUntil.Value)
            {
                // Half-open: allow one probe attempt
                state.OpenedUntil = null;
                return false;
            }
            return true;
        }
    }

    public void RecordSuccess(string peerDomain)
    {
        var state = _states.GetOrAdd(peerDomain, _ => new PeerState());
        lock (state)
        {
            state.ConsecutiveFailures = 0;
            state.OpenedUntil = null;
            state.LastError = null;
        }
    }

    public void RecordFailure(string peerDomain, string? error = null)
    {
        var state = _states.GetOrAdd(peerDomain, _ => new PeerState());
        lock (state)
        {
            state.ConsecutiveFailures++;
            state.LastError = error;
            if (state.ConsecutiveFailures >= _failureThreshold)
            {
                state.OpenedUntil = _clock().Add(_openDuration);
            }
        }
    }

    public (string State, int ConsecutiveFailures, DateTimeOffset? OpenedUntil, string? LastError) GetSnapshot(string peerDomain)
    {
        if (!_states.TryGetValue(peerDomain, out var state))
            return ("closed", 0, null, null);

        lock (state)
        {
            var isOpen = state.OpenedUntil is not null && _clock() < state.OpenedUntil.Value;
            return (isOpen ? "open" : "closed", state.ConsecutiveFailures, state.OpenedUntil, state.LastError);
        }
    }
}
