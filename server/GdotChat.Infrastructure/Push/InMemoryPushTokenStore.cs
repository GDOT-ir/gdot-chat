using System.Collections.Concurrent;
using GdotChat.Application.Interfaces;

namespace GdotChat.Infrastructure.Push;

public sealed class InMemoryPushTokenStore : IPushTokenStore
{
    private static readonly IReadOnlyDictionary<Guid, string> EmptyTokens = new Dictionary<Guid, string>(0);
    private static readonly IReadOnlyDictionary<Guid, PushRegistration> EmptyRegistrations =
        new Dictionary<Guid, PushRegistration>(0);

    private readonly ConcurrentDictionary<Guid, PushRegistration> _registrations = new();

    public Task SetTokenAsync(
        Guid deviceId,
        string token,
        string platform = PushPlatforms.Fcm,
        CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(token))
        {
            _registrations.TryRemove(deviceId, out _);
            return Task.CompletedTask;
        }
        var normalized = PushPlatforms.Normalize(platform) ?? PushPlatforms.Fcm;
        _registrations[deviceId] = new PushRegistration(token.Trim(), normalized);
        return Task.CompletedTask;
    }

    public Task ClearTokenAsync(Guid deviceId, CancellationToken ct = default)
    {
        _registrations.TryRemove(deviceId, out _);
        return Task.CompletedTask;
    }

    public Task<string?> GetTokenAsync(Guid deviceId, CancellationToken ct = default) =>
        Task.FromResult(_registrations.TryGetValue(deviceId, out var r) ? r.Token : null);

    public Task<PushRegistration?> GetRegistrationAsync(Guid deviceId, CancellationToken ct = default) =>
        Task.FromResult(_registrations.TryGetValue(deviceId, out var r) ? r : null);

    public Task<IReadOnlyDictionary<Guid, string>> GetTokensAsync(
        IReadOnlyList<Guid> deviceIds,
        CancellationToken ct = default)
    {
        if (deviceIds.Count == 0)
            return Task.FromResult(EmptyTokens);

        Dictionary<Guid, string>? found = null;
        foreach (var id in deviceIds)
        {
            if (_registrations.TryGetValue(id, out var reg) && !string.IsNullOrWhiteSpace(reg.Token))
            {
                found ??= new Dictionary<Guid, string>();
                found[id] = reg.Token;
            }
        }

        return Task.FromResult<IReadOnlyDictionary<Guid, string>>(found ?? EmptyTokens);
    }

    public Task<IReadOnlyDictionary<Guid, PushRegistration>> GetRegistrationsAsync(
        IReadOnlyList<Guid> deviceIds,
        CancellationToken ct = default)
    {
        if (deviceIds.Count == 0)
            return Task.FromResult(EmptyRegistrations);

        Dictionary<Guid, PushRegistration>? found = null;
        foreach (var id in deviceIds)
        {
            if (_registrations.TryGetValue(id, out var reg) && !string.IsNullOrWhiteSpace(reg.Token))
            {
                found ??= new Dictionary<Guid, PushRegistration>();
                found[id] = reg;
            }
        }

        return Task.FromResult<IReadOnlyDictionary<Guid, PushRegistration>>(found ?? EmptyRegistrations);
    }
}
