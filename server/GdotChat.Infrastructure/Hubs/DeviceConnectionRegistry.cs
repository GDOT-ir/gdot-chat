using System.Collections.Concurrent;
using GdotChat.Application.Interfaces;
using Microsoft.AspNetCore.SignalR;

namespace GdotChat.Infrastructure.Hubs;

/// <summary>
/// Tracks live hub connections per device so logout can close them immediately
/// (SignalR has no "abort connections of user X" API on IHubContext).
/// </summary>
public sealed class DeviceConnectionRegistry : IDeviceConnectionTerminator
{
    private readonly ConcurrentDictionary<string, ConcurrentDictionary<string, HubCallerContext>> _byDevice = new();

    public void Add(string deviceId, HubCallerContext context) =>
        _byDevice.GetOrAdd(deviceId, _ => new ConcurrentDictionary<string, HubCallerContext>())[context.ConnectionId] = context;

    public void Remove(string deviceId, string connectionId)
    {
        if (!_byDevice.TryGetValue(deviceId, out var connections)) return;
        connections.TryRemove(connectionId, out _);
        if (connections.IsEmpty)
            _byDevice.TryRemove(new KeyValuePair<string, ConcurrentDictionary<string, HubCallerContext>>(deviceId, connections));
    }

    public int CountFor(Guid deviceId) =>
        _byDevice.TryGetValue(deviceId.ToString(), out var c) ? c.Count : 0;

    public int DisconnectDevice(Guid deviceId)
    {
        if (!_byDevice.TryRemove(deviceId.ToString(), out var connections)) return 0;
        var aborted = 0;
        foreach (var ctx in connections.Values)
        {
            ctx.Abort();
            aborted++;
        }
        return aborted;
    }
}
