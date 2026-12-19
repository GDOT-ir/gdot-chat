using System.Collections.Concurrent;
using GdotChat.Application.Interfaces;

namespace GdotChat.Infrastructure.Push;

public sealed class InMemoryPushTokenStore : IPushTokenStore
{
    private static readonly IReadOnlyDictionary<Guid, string> EmptyTokens = new Dictionary<Guid, string>(0);
    private readonly ConcurrentDictionary<Guid, string> _tokens = new();

    public Task SetTokenAsync(Guid deviceId, string token, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(token))
        {
            _tokens.TryRemove(deviceId, out _);
            return Task.CompletedTask;
        }
        _tokens[deviceId] = token.Trim();
        return Task.CompletedTask;
    }

    public Task ClearTokenAsync(Guid deviceId, CancellationToken ct = default)
    {
        _tokens.TryRemove(deviceId, out _);
        return Task.CompletedTask;
    }

    public Task<string?> GetTokenAsync(Guid deviceId, CancellationToken ct = default) =>
        Task.FromResult(_tokens.TryGetValue(deviceId, out var t) ? t : null);

    public Task<IReadOnlyDictionary<Guid, string>> GetTokensAsync(
        IReadOnlyList<Guid> deviceIds,
        CancellationToken ct = default)
    {
        if (deviceIds.Count == 0)
            return Task.FromResult(EmptyTokens);

        Dictionary<Guid, string>? found = null;
        foreach (var id in deviceIds)
        {
            if (_tokens.TryGetValue(id, out var token) && !string.IsNullOrWhiteSpace(token))
            {
                found ??= new Dictionary<Guid, string>();
                found[id] = token;
            }
        }

        return Task.FromResult<IReadOnlyDictionary<Guid, string>>(found ?? EmptyTokens);
    }
}
