using System.Collections.Concurrent;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using Microsoft.AspNetCore.SignalR;
using Microsoft.Extensions.Options;

namespace GdotChat.Infrastructure.Hubs;

/// <summary>
/// Tracks live hub connections per device so logout can close them immediately
/// (SignalR has no "abort connections of user X" API on IHubContext), and enforces
/// a per-device concurrent connection cap by evicting the oldest connection(s) (SEC-11).
/// </summary>
public sealed class DeviceConnectionRegistry : IDeviceConnectionTerminator
{
    private sealed class DeviceBucket
    {
        public readonly object Gate = new();
        public readonly Dictionary<string, (long Sequence, HubCallerContext Context)> Connections = new(StringComparer.Ordinal);
        public bool Removed;
    }

    private readonly ConcurrentDictionary<string, DeviceBucket> _byDevice = new(StringComparer.Ordinal);
    private readonly int _maxConnectionsPerDevice;
    private long _nextSequence;
    private int _activeConnections;

    public DeviceConnectionRegistry(IOptions<SignalROptions>? options = null)
    {
        _maxConnectionsPerDevice = (options?.Value ?? new SignalROptions()).GetNormalizedMaxConnectionsPerDevice();
    }

    public int MaxConnectionsPerDevice => _maxConnectionsPerDevice;

    public int ActiveConnectionCount => Math.Max(0, Volatile.Read(ref _activeConnections));

    public void Add(string deviceId, HubCallerContext context)
    {
        var seq = Interlocked.Increment(ref _nextSequence);
        List<HubCallerContext>? evicted = null;

        while (true)
        {
            var bucket = _byDevice.GetOrAdd(deviceId, static _ => new DeviceBucket());
            lock (bucket.Gate)
            {
                if (bucket.Removed)
                    continue;

                if (!bucket.Connections.ContainsKey(context.ConnectionId))
                    Interlocked.Increment(ref _activeConnections);
                bucket.Connections[context.ConnectionId] = (seq, context);

                while (bucket.Connections.Count > _maxConnectionsPerDevice)
                {
                    string? oldestKey = null;
                    long oldestSeq = long.MaxValue;
                    HubCallerContext? oldestCtx = null;

                    foreach (var kvp in bucket.Connections)
                    {
                        if (kvp.Key == context.ConnectionId)
                            continue;
                        if (kvp.Value.Sequence < oldestSeq)
                        {
                            oldestSeq = kvp.Value.Sequence;
                            oldestKey = kvp.Key;
                            oldestCtx = kvp.Value.Context;
                        }
                    }

                    if (oldestKey is null || oldestCtx is null)
                        break;

                    if (bucket.Connections.Remove(oldestKey))
                        Interlocked.Decrement(ref _activeConnections);
                    evicted ??= new List<HubCallerContext>(1);
                    evicted.Add(oldestCtx);
                }

                break;
            }
        }

        if (evicted is not null)
        {
            foreach (var ctx in evicted)
                ctx.Abort();
        }
    }

    public void Remove(string deviceId, string connectionId)
    {
        if (!_byDevice.TryGetValue(deviceId, out var bucket)) return;
        lock (bucket.Gate)
        {
            if (bucket.Removed) return;
            if (bucket.Connections.Remove(connectionId))
                Interlocked.Decrement(ref _activeConnections);
            if (bucket.Connections.Count == 0)
            {
                bucket.Removed = true;
                _byDevice.TryRemove(new KeyValuePair<string, DeviceBucket>(deviceId, bucket));
            }
        }
    }

    public int CountFor(Guid deviceId)
    {
        if (!_byDevice.TryGetValue(deviceId.ToString(), out var bucket)) return 0;
        lock (bucket.Gate)
        {
            return bucket.Removed ? 0 : bucket.Connections.Count;
        }
    }

    public int DisconnectDevice(Guid deviceId)
    {
        if (!_byDevice.TryRemove(deviceId.ToString(), out var bucket)) return 0;
        List<HubCallerContext> snapshot;
        lock (bucket.Gate)
        {
            bucket.Removed = true;
            snapshot = new List<HubCallerContext>(bucket.Connections.Count);
            foreach (var entry in bucket.Connections.Values)
                snapshot.Add(entry.Context);
            Interlocked.Add(ref _activeConnections, -snapshot.Count);
            bucket.Connections.Clear();
        }

        foreach (var ctx in snapshot)
            ctx.Abort();

        return snapshot.Count;
    }
}
