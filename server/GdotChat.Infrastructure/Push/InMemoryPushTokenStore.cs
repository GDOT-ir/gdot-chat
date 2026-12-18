using System.Collections.Concurrent;
using GdotChat.Application.Interfaces;

namespace GdotChat.Infrastructure.Push;

public sealed class InMemoryPushTokenStore : IPushTokenStore
{
    private readonly ConcurrentDictionary<Guid, string> _tokens = new();

    public void SetToken(Guid deviceId, string token)
    {
        if (string.IsNullOrWhiteSpace(token))
        {
            _tokens.TryRemove(deviceId, out _);
            return;
        }
        _tokens[deviceId] = token.Trim();
    }

    public void ClearToken(Guid deviceId) => _tokens.TryRemove(deviceId, out _);

    public string? GetToken(Guid deviceId) => _tokens.TryGetValue(deviceId, out var t) ? t : null;
}
