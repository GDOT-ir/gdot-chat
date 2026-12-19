using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Application.Interfaces;
using GdotChat.Infrastructure.Notifications;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Infrastructure.Push;
using GdotChat.Tests.Identity;
using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace GdotChat.Tests.Integration;

/// <summary>
/// PERF-04 tests for PostgreSQL-backed push token persistence, logout/revocation cleanup,
/// and SignalRMessageNotifier batched / short-circuited push lookups.
/// </summary>
[Collection("Integration")]
public sealed class PostgresPushTokenStoreTests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public PostgresPushTokenStoreTests(GdotChatWebApplicationFactory factory) => _factory = factory;

    [Fact]
    public async Task SetTokenAsync_PersistsAcrossFreshStoreAndScope()
    {
        using var anon = _factory.CreateClient();
        var auth = await anon.RegisterAsync();

        var scopeFactory = _factory.Services.GetRequiredService<IServiceScopeFactory>();
        var writerStore = new PostgresPushTokenStore(scopeFactory);
        await writerStore.SetTokenAsync(auth.DeviceId, "  fcm-token-persisted-123  ");

        // Fresh store instance (simulating server restart / different node) reads the persisted token.
        var readerStore = new PostgresPushTokenStore(scopeFactory);
        var token = await readerStore.GetTokenAsync(auth.DeviceId);
        Assert.Equal("fcm-token-persisted-123", token);

        await using var scope = scopeFactory.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var row = await db.Devices.AsNoTracking().SingleAsync(d => d.Id == auth.DeviceId);
        Assert.Equal("fcm-token-persisted-123", row.PushToken);
        Assert.NotNull(row.PushTokenUpdatedAt);
    }

    [Fact]
    public async Task SetTokenAsync_OverwritesExistingAndWhitespaceClears()
    {
        using var anon = _factory.CreateClient();
        var auth = await anon.RegisterAsync();

        var scopeFactory = _factory.Services.GetRequiredService<IServiceScopeFactory>();
        var store = new PostgresPushTokenStore(scopeFactory);

        await store.SetTokenAsync(auth.DeviceId, "token-v1");
        DateTimeOffset firstUpdatedAt;
        await using (var scope = scopeFactory.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var row = await db.Devices.AsNoTracking().SingleAsync(d => d.Id == auth.DeviceId);
            Assert.Equal("token-v1", row.PushToken);
            Assert.NotNull(row.PushTokenUpdatedAt);
            firstUpdatedAt = row.PushTokenUpdatedAt!.Value;
        }

        await Task.Delay(15);
        await store.SetTokenAsync(auth.DeviceId, "token-v2");
        await using (var scope = scopeFactory.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var row = await db.Devices.AsNoTracking().SingleAsync(d => d.Id == auth.DeviceId);
            Assert.Equal("token-v2", row.PushToken);
            Assert.NotNull(row.PushTokenUpdatedAt);
            Assert.True(row.PushTokenUpdatedAt!.Value >= firstUpdatedAt);
        }

        // Setting whitespace/empty clears both columns.
        await store.SetTokenAsync(auth.DeviceId, "   ");
        Assert.Null(await store.GetTokenAsync(auth.DeviceId));

        await using (var scope = scopeFactory.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var row = await db.Devices.AsNoTracking().SingleAsync(d => d.Id == auth.DeviceId);
            Assert.Null(row.PushToken);
            Assert.Null(row.PushTokenUpdatedAt);
        }
    }

    [Fact]
    public async Task GetTokensAsync_BatchesDeduplicatesSkipsNullAndHandlesEmpty()
    {
        using var anon = _factory.CreateClient();
        var d1 = await anon.RegisterAsync();
        var d2 = await anon.RegisterAsync();
        var d3 = await anon.RegisterAsync();

        var store = _factory.Services.GetRequiredService<IPushTokenStore>();
        await store.SetTokenAsync(d1.DeviceId, "tok-1");
        await store.SetTokenAsync(d2.DeviceId, "tok-2");
        // d3 intentionally has no push token.

        var empty = await store.GetTokensAsync(Array.Empty<Guid>());
        Assert.Empty(empty);

        var unknownId = Guid.NewGuid();
        var batch = await store.GetTokensAsync(new[]
        {
            d1.DeviceId,
            d2.DeviceId,
            d1.DeviceId, // duplicate
            d3.DeviceId, // null token
            unknownId,   // nonexistent device
        });

        Assert.Equal(2, batch.Count);
        Assert.Equal("tok-1", batch[d1.DeviceId]);
        Assert.Equal("tok-2", batch[d2.DeviceId]);
        Assert.False(batch.ContainsKey(d3.DeviceId));
        Assert.False(batch.ContainsKey(unknownId));
    }

    [Fact]
    public async Task Logout_ClearsPushTokenInPostgres()
    {
        using var anon = _factory.CreateClient();
        var auth = await anon.RegisterAsync();
        using var client = TestFlows.ClientFor(_factory, auth);

        var putRes = await client.PutAsJsonAsync("/v1/devices/me/push-token", new { token = "logout-clear-token" });
        Assert.Equal(HttpStatusCode.NoContent, putRes.StatusCode);

        var store = _factory.Services.GetRequiredService<IPushTokenStore>();
        Assert.Equal("logout-clear-token", await store.GetTokenAsync(auth.DeviceId));

        var logoutRes = await client.PostAsync("/v1/auth/logout", null);
        Assert.Equal(HttpStatusCode.NoContent, logoutRes.StatusCode);

        Assert.Null(await store.GetTokenAsync(auth.DeviceId));

        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var row = await db.Devices.AsNoTracking().SingleAsync(d => d.Id == auth.DeviceId);
        Assert.Null(row.PushToken);
        Assert.Null(row.PushTokenUpdatedAt);
    }

    [Fact]
    public async Task DeviceRevocation_ClearsPushTokenInPostgres()
    {
        var (acct, _, b, _, bAuth) = await CreateTwoDevicesAsync();
        using var _ = acct;

        using var bClient = TestFlows.ClientFor(_factory, bAuth);
        var putRes = await bClient.PutAsJsonAsync("/v1/devices/me/push-token", new { token = "revoke-clear-token" });
        Assert.Equal(HttpStatusCode.NoContent, putRes.StatusCode);

        var store = _factory.Services.GetRequiredService<IPushTokenStore>();
        Assert.Equal("revoke-clear-token", await store.GetTokenAsync(b.Id));

        var v3 = acct.SignMik(acct.Body(3, acct.Carried(b.Id), [new RemovedDevice(b.Id, RemovalReason.REVOKE)]));
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v3)).StatusCode);

        Assert.Null(await store.GetTokenAsync(b.Id));

        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var row = await db.Devices.AsNoTracking().SingleAsync(d => d.Id == b.Id);
        Assert.Null(row.PushToken);
        Assert.Null(row.PushTokenUpdatedAt);
    }

    [Fact]
    public async Task SignalRMessageNotifier_SkipsStoreWhenUnconfigured_AndBatchesWhenConfigured()
    {
        var hubContext = new StubHubContext();
        var d1 = Guid.NewGuid();
        var d2 = Guid.NewGuid();
        var d3 = Guid.NewGuid();
        var envId = Guid.NewGuid();

        // 1. Unconfigured dispatcher: zero push token store lookups.
        var unconfiguredDispatcher = new RecordingPushDispatcher(isConfigured: false);
        var unconfiguredStore = new SpyPushTokenStore(new Dictionary<Guid, string>
        {
            [d1] = "tok-1",
            [d2] = "tok-2",
        });
        var notifierUnconfigured = new SignalRMessageNotifier(hubContext, unconfiguredDispatcher, unconfiguredStore);

        await notifierUnconfigured.NotifyEnvelopeAvailableAsync(d1, envId);
        await notifierUnconfigured.NotifyEnvelopeAvailableManyAsync(new[] { d1, d2, d1 }, envId);

        Assert.Equal(0, unconfiguredStore.SingleCalls);
        Assert.Equal(0, unconfiguredStore.BatchCalls);
        Assert.Empty(unconfiguredDispatcher.SentWakeTokens);

        // 2. Configured dispatcher: NotifyEnvelopeAvailableManyAsync uses ONE batched GetTokensAsync call.
        var configuredDispatcher = new RecordingPushDispatcher(isConfigured: true);
        var configuredStore = new SpyPushTokenStore(new Dictionary<Guid, string>
        {
            [d1] = "tok-1",
            [d2] = "tok-2",
        });
        var notifierConfigured = new SignalRMessageNotifier(hubContext, configuredDispatcher, configuredStore);

        await notifierConfigured.NotifyEnvelopeAvailableManyAsync(new[] { d1, d2, d1, d3 }, envId);

        Assert.Equal(0, configuredStore.SingleCalls);
        Assert.Equal(1, configuredStore.BatchCalls);
        Assert.Equal(3, configuredStore.LastBatchIds.Count); // d1, d2, d3 deduplicated
        Assert.Contains(d1, configuredStore.LastBatchIds);
        Assert.Contains(d2, configuredStore.LastBatchIds);
        Assert.Contains(d3, configuredStore.LastBatchIds);

        // Wait briefly for fire-and-forget wake tasks to record.
        var deadline = DateTime.UtcNow.AddSeconds(3);
        while (configuredDispatcher.SentWakeTokens.Count < 2 && DateTime.UtcNow < deadline)
            await Task.Delay(10);

        Assert.Contains("tok-1", configuredDispatcher.SentWakeTokens);
        Assert.Contains("tok-2", configuredDispatcher.SentWakeTokens);
    }

    private async Task<(KitAccount Acct, KitDevice A, KitDevice B, AuthResultDto AAuth, AuthResultDto BAuth)> CreateTwoDevicesAsync()
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        var b = acct.NewPhone();
        var v2 = acct.SignMik(acct.Body(2, [.. acct.Carried(), acct.Entry(b, acct.MikCert(b), 2)]));
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v2, b.Bundle())).StatusCode);
        return (acct, a, b, await ChallengeKit.LoginAsync(_factory, a), await ChallengeKit.LoginAsync(_factory, b));
    }

    private sealed class RecordingPushDispatcher : IPushDispatcher
    {
        public RecordingPushDispatcher(bool isConfigured) => IsConfigured = isConfigured;
        public bool IsConfigured { get; }
        public ConcurrentBag<string> SentWakeTokens { get; } = [];

        public Task<PushDispatchResult> SendWakeAsync(string token, CancellationToken ct = default)
        {
            SentWakeTokens.Add(token);
            return Task.FromResult(new PushDispatchResult(true));
        }

        public Task<PushDispatchResult> SendProbeAsync(string token, string probeId, CancellationToken ct = default) =>
            Task.FromResult(new PushDispatchResult(true));
    }

    private sealed class SpyPushTokenStore : IPushTokenStore
    {
        private readonly Dictionary<Guid, string> _tokens;
        public int SingleCalls { get; private set; }
        public int BatchCalls { get; private set; }
        public IReadOnlyList<Guid> LastBatchIds { get; private set; } = Array.Empty<Guid>();

        public SpyPushTokenStore(Dictionary<Guid, string> tokens) => _tokens = tokens;

        public Task SetTokenAsync(Guid deviceId, string token, string platform = PushPlatforms.Fcm, CancellationToken ct = default)
        {
            _tokens[deviceId] = token;
            return Task.CompletedTask;
        }

        public Task ClearTokenAsync(Guid deviceId, CancellationToken ct = default)
        {
            _tokens.Remove(deviceId);
            return Task.CompletedTask;
        }

        public Task<string?> GetTokenAsync(Guid deviceId, CancellationToken ct = default)
        {
            SingleCalls++;
            return Task.FromResult(_tokens.TryGetValue(deviceId, out var t) ? t : null);
        }

        public Task<IReadOnlyDictionary<Guid, string>> GetTokensAsync(
            IReadOnlyList<Guid> deviceIds,
            CancellationToken ct = default)
        {
            BatchCalls++;
            LastBatchIds = deviceIds.ToArray();
            var result = new Dictionary<Guid, string>();
            foreach (var id in deviceIds)
            {
                if (_tokens.TryGetValue(id, out var t))
                    result[id] = t;
            }
            return Task.FromResult<IReadOnlyDictionary<Guid, string>>(result);
        }

        public Task<PushRegistration?> GetRegistrationAsync(Guid deviceId, CancellationToken ct = default)
        {
            SingleCalls++;
            return Task.FromResult(_tokens.TryGetValue(deviceId, out var t) ? new PushRegistration(t, PushPlatforms.Fcm) : null);
        }

        public Task<IReadOnlyDictionary<Guid, PushRegistration>> GetRegistrationsAsync(
            IReadOnlyList<Guid> deviceIds,
            CancellationToken ct = default)
        {
            BatchCalls++;
            LastBatchIds = deviceIds.ToArray();
            var result = new Dictionary<Guid, PushRegistration>();
            foreach (var id in deviceIds)
            {
                if (_tokens.TryGetValue(id, out var t))
                    result[id] = new PushRegistration(t, PushPlatforms.Fcm);
            }
            return Task.FromResult<IReadOnlyDictionary<Guid, PushRegistration>>(result);
        }
    }

    private sealed class StubHubContext : IHubContext<GdotChat.Infrastructure.Hubs.MessageRelayHub>
    {
        public IHubClients Clients { get; } = new StubHubClients();
        public IGroupManager Groups => throw new NotImplementedException();
    }

    private sealed class StubHubClients : IHubClients
    {
        private static readonly IClientProxy NoOp = new StubClientProxy();
        public IClientProxy All => NoOp;
        public IClientProxy AllExcept(IReadOnlyList<string> excludedConnectionIds) => NoOp;
        public IClientProxy Client(string connectionId) => NoOp;
        public IClientProxy Clients(IReadOnlyList<string> connectionIds) => NoOp;
        public IClientProxy Group(string groupName) => NoOp;
        public IClientProxy GroupExcept(string groupName, IReadOnlyList<string> excludedConnectionIds) => NoOp;
        public IClientProxy Groups(IReadOnlyList<string> groupNames) => NoOp;
        public IClientProxy User(string userId) => NoOp;
        public IClientProxy Users(IReadOnlyList<string> userIds) => NoOp;
    }

    private sealed class StubClientProxy : IClientProxy
    {
        public Task SendCoreAsync(string method, object?[] args, CancellationToken cancellationToken = default) =>
            Task.CompletedTask;
    }
}
