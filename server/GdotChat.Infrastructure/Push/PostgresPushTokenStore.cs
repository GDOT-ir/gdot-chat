using GdotChat.Application.Interfaces;
using GdotChat.Domain.Enums;
using GdotChat.Infrastructure.Persistence;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Infrastructure.Push;

/// <summary>
/// PERF-04 / FEAT-04: PostgreSQL-backed push token & platform store.
/// Persists each device's optional wake-up push token and platform ("fcm" / "apns")
/// on the <c>devices</c> table so tokens survive API restarts and work across multiple API nodes.
/// </summary>
public sealed class PostgresPushTokenStore : IPushTokenStore
{
    private static readonly IReadOnlyDictionary<Guid, string> EmptyTokens = new Dictionary<Guid, string>(0);
    private static readonly IReadOnlyDictionary<Guid, PushRegistration> EmptyRegistrations =
        new Dictionary<Guid, PushRegistration>(0);

    private readonly IServiceScopeFactory _scopeFactory;

    public PostgresPushTokenStore(IServiceScopeFactory scopeFactory)
    {
        _scopeFactory = scopeFactory;
    }

    public async Task SetTokenAsync(
        Guid deviceId,
        string token,
        string platform = PushPlatforms.Fcm,
        CancellationToken ct = default)
    {
        var trimmed = token?.Trim();
        if (string.IsNullOrWhiteSpace(trimmed))
        {
            await ClearTokenAsync(deviceId, ct);
            return;
        }

        var normalizedPlatform = PushPlatforms.Normalize(platform) ?? PushPlatforms.Fcm;

        await using var scope = _scopeFactory.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var now = DateTimeOffset.UtcNow;
        await db.Devices
            .Where(d => d.Id == deviceId && (d.State == DeviceState.Active || d.State == DeviceState.Pending))
            .ExecuteUpdateAsync(
                s => s.SetProperty(d => d.PushToken, trimmed)
                      .SetProperty(d => d.PushPlatform, normalizedPlatform)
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
                      .SetProperty(d => d.PushPlatform, (string?)null)
                      .SetProperty(d => d.PushTokenUpdatedAt, (DateTimeOffset?)null),
                ct);
    }

    public async Task<string?> GetTokenAsync(Guid deviceId, CancellationToken ct = default)
    {
        var reg = await GetRegistrationAsync(deviceId, ct);
        return reg?.Token;
    }

    public async Task<PushRegistration?> GetRegistrationAsync(Guid deviceId, CancellationToken ct = default)
    {
        await using var scope = _scopeFactory.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var row = await db.Devices
            .AsNoTracking()
            .Where(d => d.Id == deviceId
                && (d.State == DeviceState.Active || d.State == DeviceState.Pending)
                && d.PushToken != null)
            .Select(d => new { d.PushToken, d.PushPlatform })
            .FirstOrDefaultAsync(ct);

        if (row is null || string.IsNullOrWhiteSpace(row.PushToken))
            return null;

        return new PushRegistration(
            row.PushToken,
            PushPlatforms.Normalize(row.PushPlatform) ?? PushPlatforms.Fcm);
    }

    public async Task<IReadOnlyDictionary<Guid, string>> GetTokensAsync(
        IReadOnlyList<Guid> deviceIds,
        CancellationToken ct = default)
    {
        var regs = await GetRegistrationsAsync(deviceIds, ct);
        if (regs.Count == 0)
            return EmptyTokens;

        var result = new Dictionary<Guid, string>(regs.Count);
        foreach (var (id, reg) in regs)
            result[id] = reg.Token;
        return result;
    }

    public async Task<IReadOnlyDictionary<Guid, PushRegistration>> GetRegistrationsAsync(
        IReadOnlyList<Guid> deviceIds,
        CancellationToken ct = default)
    {
        if (deviceIds.Count == 0)
            return EmptyRegistrations;

        var distinctIds = deviceIds.Distinct().ToArray();
        if (distinctIds.Length == 0)
            return EmptyRegistrations;

        await using var scope = _scopeFactory.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var rows = await db.Devices
            .AsNoTracking()
            .Where(d => distinctIds.Contains(d.Id)
                && (d.State == DeviceState.Active || d.State == DeviceState.Pending)
                && d.PushToken != null
                && d.PushToken != "")
            .Select(d => new { d.Id, d.PushToken, d.PushPlatform })
            .ToListAsync(ct);

        if (rows.Count == 0)
            return EmptyRegistrations;

        var result = new Dictionary<Guid, PushRegistration>(rows.Count);
        foreach (var row in rows)
        {
            if (!string.IsNullOrWhiteSpace(row.PushToken))
            {
                result[row.Id] = new PushRegistration(
                    row.PushToken,
                    PushPlatforms.Normalize(row.PushPlatform) ?? PushPlatforms.Fcm);
            }
        }
        return result.Count == 0 ? EmptyRegistrations : result;
    }
}
