using GdotChat.Application.Interfaces;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Infrastructure.Persistence;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Infrastructure.Push;

/// <summary>
/// PERF-04: PostgreSQL-backed push token store. Safe to register as a Singleton (used by
/// <c>SignalRMessageNotifier</c> / <c>EnvelopeNotifyWorker</c>) because each call opens a short-lived
/// DI scope for <see cref="AppDbContext"/>.
/// </summary>
public sealed class PostgresPushTokenStore : IPushTokenStore
{
    private static readonly IReadOnlyDictionary<Guid, string> EmptyTokens = new Dictionary<Guid, string>(0);
    private readonly IServiceScopeFactory _scopeFactory;

    public PostgresPushTokenStore(IServiceScopeFactory scopeFactory)
    {
        _scopeFactory = scopeFactory;
    }

    public async Task SetTokenAsync(Guid deviceId, string token, CancellationToken ct = default)
    {
        var trimmed = token?.Trim();
        if (string.IsNullOrWhiteSpace(trimmed))
        {
            await ClearTokenAsync(deviceId, ct);
            return;
        }

        var now = DateTimeOffset.UtcNow;
        await using var scope = _scopeFactory.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        await db.Devices
            .Where(d => d.Id == deviceId && (d.State == DeviceState.Active || d.State == DeviceState.Pending))
            .ExecuteUpdateAsync(
                s => s.SetProperty(d => d.PushToken, trimmed)
                      .SetProperty(d => d.PushTokenUpdatedAt, now),
                ct);
    }

    public async Task ClearTokenAsync(Guid deviceId, CancellationToken ct = default)
    {
        await using var scope = _scopeFactory.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        await db.Devices
            .Where(d => d.Id == deviceId)
            .ExecuteUpdateAsync(
                s => s.SetProperty(d => d.PushToken, (string?)null)
                      .SetProperty(d => d.PushTokenUpdatedAt, (DateTimeOffset?)null),
                ct);
    }

    public async Task<string?> GetTokenAsync(Guid deviceId, CancellationToken ct = default)
    {
        await using var scope = _scopeFactory.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var token = await db.Devices
            .AsNoTracking()
            .Where(d => d.Id == deviceId
                && (d.State == DeviceState.Active || d.State == DeviceState.Pending)
                && d.PushToken != null)
            .Select(d => d.PushToken)
            .FirstOrDefaultAsync(ct);
        return string.IsNullOrWhiteSpace(token) ? null : token;
    }

    public async Task<IReadOnlyDictionary<Guid, string>> GetTokensAsync(
        IReadOnlyList<Guid> deviceIds,
        CancellationToken ct = default)
    {
        if (deviceIds.Count == 0)
            return EmptyTokens;

        var distinctIds = deviceIds.Distinct().ToArray();
        if (distinctIds.Length == 0)
            return EmptyTokens;

        await using var scope = _scopeFactory.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var rows = await db.Devices
            .AsNoTracking()
            .Where(d => distinctIds.Contains(d.Id)
                && (d.State == DeviceState.Active || d.State == DeviceState.Pending)
                && d.PushToken != null
                && d.PushToken != "")
            .Select(d => new { d.Id, d.PushToken })
            .ToListAsync(ct);

        if (rows.Count == 0)
            return EmptyTokens;

        var result = new Dictionary<Guid, string>(rows.Count);
        foreach (var row in rows)
        {
            if (!string.IsNullOrWhiteSpace(row.PushToken))
                result[row.Id] = row.PushToken;
        }
        return result.Count == 0 ? EmptyTokens : result;
    }
}
