using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Options;
using GdotChat.Domain.Entities;
using GdotChat.Infrastructure.Federation;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Integration;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Xunit;

namespace GdotChat.Tests.Federation;

/// <summary>
/// SEC-90 Option B: exact HTTP 403 GROUP_NOT_SYNCED retry with exponential backoff, TTL expiry,
/// deduplicated home-server re-sync, non-home safety, relay failover, and transit relay handling.
/// Uses a deterministic controllable clock (no sleeps).
/// </summary>
[Collection("Integration")]
public sealed class GroupNotSyncedRetrySec90Tests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public GroupNotSyncedRetrySec90Tests(GdotChatWebApplicationFactory factory) => _factory = factory;

    [Theory]
    [InlineData(403, "{\"error\":\"GROUP_NOT_SYNCED\"}", true)]
    [InlineData(403, "{\"error\":\"GROUP_NOT_SYNCED\",\"message\":\"missing group\"}", true)]
    [InlineData(403, "{\"error\":\"GROUP_NOT_SYNCED_EXTRA\"}", false)]
    [InlineData(403, "{\"error\":\"NOT_A_MEMBER\",\"message\":\"GROUP_NOT_SYNCED\"}", false)]
    [InlineData(403, "{\"error\":\"GROUP_ROUTE_NOT_AUTHORIZED\"}", false)]
    [InlineData(403, "{\"error\":\"group_not_synced\"}", false)]
    [InlineData(403, "GROUP_NOT_SYNCED", false)]
    [InlineData(403, "{invalid-json", false)]
    [InlineData(403, "", false)]
    [InlineData(401, "{\"error\":\"GROUP_NOT_SYNCED\"}", false)]
    [InlineData(404, "{\"error\":\"GROUP_NOT_SYNCED\"}", false)]
    [InlineData(500, "{\"error\":\"GROUP_NOT_SYNCED\"}", false)]
    public void IsExactGroupNotSynced_MatchesOnlyExact403ErrorCode(int status, string body, bool expected)
    {
        Assert.Equal(expected, GroupNotSyncedRetryPolicy.IsExactGroupNotSynced(status, body));
    }

    [Fact]
    public async Task GroupNotSynced_RetriesWithBackoff_ResyncsOnce_AndSucceedsAfterSync()
    {
        var ownDomain = $"home-{Guid.NewGuid():N}.sec90.example";
        var peerDomain = $"peer-{Guid.NewGuid():N}.sec90.example";
        var groupId = Guid.NewGuid();
        var clock = new FakeClock(new DateTimeOffset(2026, 12, 26, 12, 0, 0, TimeSpan.Zero));
        await ParkForeignDueRowsAsync(clock.Now);

        Guid outboxId;
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            SeedGroupRouteAndOp(db, groupId, ownDomain, peerDomain, clock.Now);
            outboxId = SeedGroupMessageOutbox(db, groupId, peerDomain, clock.Now, expiresAt: clock.Now.AddHours(72));
            await db.SaveChangesAsync();
        }

        var synced = false;
        var stub = new PathRecordingHttpClient((peer, method, path, body, _) =>
        {
            if (path.EndsWith("/sync", StringComparison.Ordinal))
            {
                synced = true;
                return Task.FromResult(new S2SHttpResult(true, 200, "{}"));
            }
            if (!synced)
                return Task.FromResult(new S2SHttpResult(false, 403, "{\"error\":\"GROUP_NOT_SYNCED\"}", "Peer returned HTTP 403"));
            return Task.FromResult(new S2SHttpResult(true, 200, "{}"));
        });

        var worker = CreateWorker(stub, new FederationOptions
        {
            Enabled = true,
            ServerDomain = ownDomain,
            OutboxMaxAttempts = 5,
            OutboxTtlHours = 72,
        }, clock);

        // First attempt: 403 GROUP_NOT_SYNCED -> pending with 5s backoff + 1 signed sync push
        await worker.ProcessPendingBatchAsync();
        Assert.Equal(1, stub.Calls.Count(c => c.Path == $"/v1/s2s/groups/{groupId}/sync"));
        Assert.True(synced);
        var syncCall = stub.Calls.Single(c => c.Path == $"/v1/s2s/groups/{groupId}/sync");
        Assert.Contains(groupId.ToString(), syncCall.Body);
        Assert.Contains(peerDomain, syncCall.Body);

        await using (var verify = _factory.Services.CreateAsyncScope())
        {
            var db = verify.ServiceProvider.GetRequiredService<AppDbContext>();
            var row = await db.FederatedOutbox.AsNoTracking().SingleAsync(o => o.Id == outboxId);
            Assert.Equal("pending", row.Status);
            Assert.Equal("GROUP_NOT_SYNCED", row.LastError);
            Assert.Equal(1, row.AttemptCount);
            Assert.Equal(clock.Now.AddSeconds(5), row.NextAttemptAt);
            Assert.Null(row.CompletedAt);
        }

        // Before backoff elapses: worker must NOT claim it early
        clock.Advance(TimeSpan.FromSeconds(4));
        Assert.Equal(0, await worker.ProcessPendingBatchAsync());

        // Advance to exact retry time: succeeds after sync
        clock.Advance(TimeSpan.FromSeconds(1));
        await worker.ProcessPendingBatchAsync();
        await using (var verify = _factory.Services.CreateAsyncScope())
        {
            var db = verify.ServiceProvider.GetRequiredService<AppDbContext>();
            var row = await db.FederatedOutbox.AsNoTracking().SingleAsync(o => o.Id == outboxId);
            Assert.Equal("delivered", row.Status);
            Assert.Equal(2, row.AttemptCount);
            Assert.Null(row.LastError);
            Assert.NotNull(row.CompletedAt);
        }
    }

    [Fact]
    public async Task Other403_DeadLettersImmediately_WithoutResync()
    {
        var ownDomain = $"home-{Guid.NewGuid():N}.sec90.example";
        var peerDomain = $"peer-{Guid.NewGuid():N}.sec90.example";
        var groupId = Guid.NewGuid();
        var clock = new FakeClock(new DateTimeOffset(2026, 12, 26, 12, 0, 0, TimeSpan.Zero));
        await ParkForeignDueRowsAsync(clock.Now);

        Guid outboxId;
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            SeedGroupRouteAndOp(db, groupId, ownDomain, peerDomain, clock.Now);
            outboxId = SeedGroupMessageOutbox(db, groupId, peerDomain, clock.Now, expiresAt: clock.Now.AddHours(72));
            await db.SaveChangesAsync();
        }

        var stub = new PathRecordingHttpClient((_, _, _, _, _) =>
            Task.FromResult(new S2SHttpResult(false, 403, "{\"error\":\"GROUP_ROUTE_NOT_AUTHORIZED\"}", "forbidden")));

        var worker = CreateWorker(stub, new FederationOptions { Enabled = true, ServerDomain = ownDomain }, clock);
        await worker.ProcessPendingBatchAsync();

        Assert.DoesNotContain(stub.Calls, c => c.Path.EndsWith("/sync", StringComparison.Ordinal));
        await using var verify = _factory.Services.CreateAsyncScope();
        var row = await verify.ServiceProvider.GetRequiredService<AppDbContext>().FederatedOutbox.AsNoTracking().SingleAsync(o => o.Id == outboxId);
        Assert.Equal("dead_letter", row.Status);
        Assert.Equal(1, row.AttemptCount);
        Assert.NotNull(row.CompletedAt);
    }

    [Fact]
    public async Task GroupNotSynced_TtlExpiry_AndMaxAttempts_DeadLetter()
    {
        var ownDomain = $"home-{Guid.NewGuid():N}.sec90.example";
        var peerDomain = $"peer-{Guid.NewGuid():N}.sec90.example";
        var groupId = Guid.NewGuid();
        var clock = new FakeClock(new DateTimeOffset(2026, 12, 26, 12, 0, 0, TimeSpan.Zero));
        await ParkForeignDueRowsAsync(clock.Now);

        Guid expiredId;
        Guid maxAttemptId;
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            SeedGroupRouteAndOp(db, groupId, ownDomain, peerDomain, clock.Now);
            expiredId = SeedGroupMessageOutbox(db, groupId, peerDomain, clock.Now, expiresAt: clock.Now.AddSeconds(-1));
            maxAttemptId = SeedGroupMessageOutbox(db, groupId, peerDomain, clock.Now, expiresAt: clock.Now.AddHours(1), attemptCount: 1);
            await db.SaveChangesAsync();
        }

        var stub = new PathRecordingHttpClient((_, _, path, _, _) =>
            Task.FromResult(path.EndsWith("/sync", StringComparison.Ordinal)
                ? new S2SHttpResult(true, 200, "{}")
                : new S2SHttpResult(false, 403, "{\"error\":\"GROUP_NOT_SYNCED\"}", "HTTP 403")));

        var worker = CreateWorker(stub, new FederationOptions
        {
            Enabled = true,
            ServerDomain = ownDomain,
            OutboxMaxAttempts = 2,
        }, clock);

        await worker.ProcessPendingBatchAsync();

        await using var verify = _factory.Services.CreateAsyncScope();
        var db2 = verify.ServiceProvider.GetRequiredService<AppDbContext>();
        var expRow = await db2.FederatedOutbox.AsNoTracking().SingleAsync(o => o.Id == expiredId);
        Assert.Equal("dead_letter", expRow.Status);
        Assert.Equal(0, expRow.AttemptCount);
        Assert.NotNull(expRow.CompletedAt);

        var maxRow = await db2.FederatedOutbox.AsNoTracking().SingleAsync(o => o.Id == maxAttemptId);
        Assert.Equal("dead_letter", maxRow.Status);
        Assert.Equal("GROUP_NOT_SYNCED", maxRow.LastError);
        Assert.Equal(2, maxRow.AttemptCount);
        Assert.NotNull(maxRow.CompletedAt);
        Assert.DoesNotContain(stub.Calls, c => c.Path.EndsWith("/sync", StringComparison.Ordinal));
    }

    [Fact]
    public async Task GroupNotSynced_DeduplicatesResyncWithinBackoffWindow_AndAllowsAfterWindow()
    {
        var ownDomain = $"home-{Guid.NewGuid():N}.sec90.example";
        var peerDomain = $"peer-{Guid.NewGuid():N}.sec90.example";
        var groupId = Guid.NewGuid();
        var clock = new FakeClock(new DateTimeOffset(2026, 12, 26, 12, 0, 0, TimeSpan.Zero));
        await ParkForeignDueRowsAsync(clock.Now);

        Guid id1;
        Guid id2;
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            SeedGroupRouteAndOp(db, groupId, ownDomain, peerDomain, clock.Now);
            id1 = SeedGroupMessageOutbox(db, groupId, peerDomain, clock.Now, expiresAt: clock.Now.AddHours(72));
            id2 = SeedGroupMessageOutbox(db, groupId, peerDomain, clock.Now.AddSeconds(1), expiresAt: clock.Now.AddHours(72));
            await db.SaveChangesAsync();
        }

        var stub = new PathRecordingHttpClient((_, _, path, _, _) =>
            Task.FromResult(path.EndsWith("/sync", StringComparison.Ordinal)
                ? new S2SHttpResult(true, 200, "{}")
                : new S2SHttpResult(false, 403, "{\"error\":\"GROUP_NOT_SYNCED\"}", "HTTP 403")));

        var worker = CreateWorker(stub, new FederationOptions
        {
            Enabled = true,
            ServerDomain = ownDomain,
            OutboxMaxAttempts = 5,
        }, clock);

        // Both items fail with GROUP_NOT_SYNCED at the same moment (clock.Now = +1s past id2's NextAttemptAt).
        clock.Advance(TimeSpan.FromSeconds(1));
        await worker.ProcessPendingBatchAsync();
        Assert.Equal(1, stub.Calls.Count(c => c.Path == $"/v1/s2s/groups/{groupId}/sync"));

        // Still inside 5s backoff window: no second sync push even if a third row arrives.
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            SeedGroupMessageOutbox(db, groupId, peerDomain, clock.Now, expiresAt: clock.Now.AddHours(72));
            await db.SaveChangesAsync();
        }
        clock.Advance(TimeSpan.FromSeconds(2));
        await worker.ProcessPendingBatchAsync();
        Assert.Equal(1, stub.Calls.Count(c => c.Path == $"/v1/s2s/groups/{groupId}/sync"));

        // Once the 5s window elapses, next GROUP_NOT_SYNCED triggers exactly one fresh re-sync.
        clock.Advance(TimeSpan.FromSeconds(3));
        await worker.ProcessPendingBatchAsync();
        Assert.Equal(2, stub.Calls.Count(c => c.Path == $"/v1/s2s/groups/{groupId}/sync"));
    }

    [Fact]
    public async Task GroupNotSynced_NonHomeServer_DoesNotPushSync_StillRetries()
    {
        var ownDomain = $"member-{Guid.NewGuid():N}.sec90.example";
        var homeDomain = $"home-{Guid.NewGuid():N}.sec90.example";
        var peerDomain = $"peer-{Guid.NewGuid():N}.sec90.example";
        var groupId = Guid.NewGuid();
        var clock = new FakeClock(new DateTimeOffset(2026, 12, 26, 12, 0, 0, TimeSpan.Zero));
        await ParkForeignDueRowsAsync(clock.Now);

        Guid outboxId;
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            SeedGroupRouteAndOp(db, groupId, homeDomain, peerDomain, clock.Now);
            outboxId = SeedGroupMessageOutbox(db, groupId, peerDomain, clock.Now, expiresAt: clock.Now.AddHours(72));
            await db.SaveChangesAsync();
        }

        var stub = new PathRecordingHttpClient((_, _, _, _, _) =>
            Task.FromResult(new S2SHttpResult(false, 403, "{\"error\":\"GROUP_NOT_SYNCED\"}", "HTTP 403")));

        var worker = CreateWorker(stub, new FederationOptions { Enabled = true, ServerDomain = ownDomain, OutboxMaxAttempts = 5 }, clock);
        await worker.ProcessPendingBatchAsync();

        Assert.DoesNotContain(stub.Calls, c => c.Path.EndsWith("/sync", StringComparison.Ordinal));
        await using var verify = _factory.Services.CreateAsyncScope();
        var row = await verify.ServiceProvider.GetRequiredService<AppDbContext>().FederatedOutbox.AsNoTracking().SingleAsync(o => o.Id == outboxId);
        Assert.Equal("pending", row.Status);
        Assert.Equal("GROUP_NOT_SYNCED", row.LastError);
    }

    [Fact]
    public async Task GroupNotSynced_RelayFailoverAndTransitRelay_RetryWithBackoff_WithoutPenalizingHop()
    {
        var ownDomain = $"home-{Guid.NewGuid():N}.sec90.example";
        var peerDomain = $"dest-{Guid.NewGuid():N}.sec90.example";
        var relayDomain = $"relay-{Guid.NewGuid():N}.sec90.example";
        var groupId = Guid.NewGuid();
        var clock = new FakeClock(new DateTimeOffset(2026, 12, 26, 12, 0, 0, TimeSpan.Zero));
        await ParkForeignDueRowsAsync(clock.Now);

        using var destRelayKey = X25519FederationRelayEncryptionKey.FromEd25519Seed(RandomNumberGenerator.GetBytes(32));
        var relayEncPub = Convert.ToBase64String(destRelayKey.PublicKey);
        var signer = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        var relaySigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        var opts = new FederationOptions
        {
            Enabled = true,
            ServerDomain = ownDomain,
            OutboxMaxAttempts = 5,
            Relay = new FederationRelayOptions { Enabled = true, DefaultMaxHops = 3, MaxHopsCap = 5, EnvelopeTtlSeconds = 300, RouteTtlSeconds = 300 },
            Peers =
            [
                new FederationPeerConfig { Domain = peerDomain, BaseUrl = "https://dest.invalid", PublicKeyBase64 = Convert.ToBase64String(signer.PublicKey), RelayEncryptionPublicKey = relayEncPub, Enabled = true, AllowRelayTransit = true },
                new FederationPeerConfig { Domain = relayDomain, BaseUrl = "https://relay.invalid", PublicKeyBase64 = Convert.ToBase64String(relaySigner.PublicKey), Enabled = true, AllowRelayTransit = true },
            ],
        };
        var monitor = new StaticOptionsMonitor(opts);
        var peerRegistry = new FederationPeerRegistry(monitor);
        var breaker = new OpenForDomainBreaker(peerDomain);
        var routing = new MeshRoutingTable(monitor, peerRegistry, breaker, () => clock.Now);
        var ann = RelayEnvelopeCrypto.SignRouteAnnouncement(
            relaySigner,
            relayDomain,
            [new S2SRouteEntryDto(peerDomain, 1, [relayDomain, peerDomain])],
            TimeSpan.FromSeconds(300),
            clock.Now);
        var mergeRes = routing.MergeAnnouncement(ann, relayDomain, clock.Now);
        Assert.True(mergeRes.Accepted, mergeRes.ErrorMessage);

        // 1. Origin direct breaker open -> relay failover returns exact 403 GROUP_NOT_SYNCED
        Guid failoverId;
        Guid transitId;
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            SeedGroupRouteAndOp(db, groupId, ownDomain, peerDomain, clock.Now);
            failoverId = SeedGroupMessageOutbox(db, groupId, peerDomain, clock.Now, expiresAt: clock.Now.AddHours(72));

            var outer = RelayEnvelopeCrypto.Seal(
                signer, ownDomain, peerDomain, relayEncPub,
                $"/v1/s2s/groups/{groupId}/messages", "{\"items\":[]}", maxHops: 3, ttl: TimeSpan.FromMinutes(5), now: clock.Now);
            transitId = Guid.NewGuid();
            db.FederatedOutbox.Add(new FederatedOutboxItem
            {
                Id = transitId,
                IdempotencyKey = $"transit-{transitId:N}",
                TargetServerDomain = relayDomain,
                EndpointPath = "/v1/s2s/relay",
                PayloadJson = JsonSerializer.Serialize(outer, new JsonSerializerOptions(JsonSerializerDefaults.Web)),
                IsRelayEnvelope = true,
                FinalDestinationDomain = peerDomain,
                Status = "pending",
                NextAttemptAt = clock.Now,
                CreatedAt = clock.Now,
                ExpiresAt = clock.Now.AddHours(1),
            });
            await db.SaveChangesAsync();
        }

        var stub = new PathRecordingHttpClient((_, _, path, _, _) =>
            Task.FromResult(new S2SHttpResult(false, 403, "{\"error\":\"GROUP_NOT_SYNCED\"}", "HTTP 403")));

        var worker = new FederatedOutboxWorker(
            new RichStubScopeFactory(_factory.Services.GetRequiredService<IServiceScopeFactory>(), stub, routing, signer, peerRegistry, breaker),
            monitor,
            NullLogger<FederatedOutboxWorker>.Instance,
            () => clock.Now);

        await worker.ProcessPendingBatchAsync();

        // Failover attempted a relay-encapsulated /sync push (since direct breaker was open for peerDomain)
        Assert.Equal(3, stub.Calls.Count(c => c.Peer == relayDomain && c.Path == "/v1/s2s/relay")); // failover msg + failover /sync + transit msg
        Assert.Equal(0, routing.GetHealthSnapshot(peerDomain, relayDomain, clock.Now).ConsecutiveFailures);

        await using var verify = _factory.Services.CreateAsyncScope();
        var vdb = verify.ServiceProvider.GetRequiredService<AppDbContext>();
        var fo = await vdb.FederatedOutbox.AsNoTracking().SingleAsync(o => o.Id == failoverId);
        Assert.Equal("pending", fo.Status);
        Assert.Equal("GROUP_NOT_SYNCED", fo.LastError);
        Assert.Equal(clock.Now.AddSeconds(5), fo.NextAttemptAt);

        var tr = await vdb.FederatedOutbox.AsNoTracking().SingleAsync(o => o.Id == transitId);
        Assert.Equal("pending", tr.Status);
        Assert.Equal("GROUP_NOT_SYNCED", tr.LastError);
        Assert.Equal(clock.Now.AddSeconds(5), tr.NextAttemptAt);
    }

    // ---- helpers ----

    private async Task ParkForeignDueRowsAsync(DateTimeOffset now)
    {
        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var future = now.AddYears(2);
        await db.FederatedOutbox
            .Where(o => o.Status == "pending" || o.Status == "processing")
            .ExecuteUpdateAsync(s => s
                .SetProperty(o => o.Status, "pending")
                .SetProperty(o => o.LockedUntil, (DateTimeOffset?)null)
                .SetProperty(o => o.NextAttemptAt, future));
    }

    private static void SeedGroupRouteAndOp(AppDbContext db, Guid groupId, string homeDomain, string remoteDomain, DateTimeOffset now)
    {
        var creatorId = Guid.NewGuid();
        db.Users.Add(new User { Id = creatorId, Username = $"sec90_{Guid.NewGuid():N}"[..20], CreatedAt = now });
        db.ChatGroups.Add(new ChatGroup { Id = groupId, CreatedByUserId = creatorId, CreatedAt = now, LastActivityAt = now });
        db.FederatedGroupRoutes.Add(new FederatedGroupRoute
        {
            Id = Guid.NewGuid(),
            GroupId = groupId,
            HomeServerDomain = homeDomain,
            RemoteUserId = Guid.NewGuid(),
            RemoteServerDomain = remoteDomain,
            Role = "member",
            JoinedAt = now,
        });
        db.GroupMembershipOps.Add(new GroupMembershipOpRecord
        {
            Id = Guid.NewGuid(),
            GroupId = groupId,
            Epoch = 1,
            Body = new byte[] { 2, 1, 2, 3 },
            Signature = new byte[] { 4, 5, 6, 7 },
            SignerUserId = Guid.NewGuid(),
            SignerDeviceId = Guid.NewGuid(),
            CreatedAt = now,
        });
    }

    private static Guid SeedGroupMessageOutbox(
        AppDbContext db,
        Guid groupId,
        string peerDomain,
        DateTimeOffset now,
        DateTimeOffset expiresAt,
        int attemptCount = 0)
    {
        var id = Guid.NewGuid();
        db.FederatedOutbox.Add(new FederatedOutboxItem
        {
            Id = id,
            IdempotencyKey = $"sec90-{id:N}",
            TargetServerDomain = peerDomain,
            EndpointPath = $"/v1/s2s/groups/{groupId}/messages",
            PayloadJson = "{\"originServerDomain\":\"test\",\"items\":[]}",
            AttemptCount = attemptCount,
            Status = "pending",
            NextAttemptAt = now,
            CreatedAt = now.AddSeconds(-10),
            ExpiresAt = expiresAt,
        });
        return id;
    }

    private FederatedOutboxWorker CreateWorker(IFederationHttpClient http, FederationOptions opts, FakeClock clock) =>
        new(
            new RichStubScopeFactory(_factory.Services.GetRequiredService<IServiceScopeFactory>(), http),
            new StaticOptionsMonitor(opts),
            NullLogger<FederatedOutboxWorker>.Instance,
            () => clock.Now);

    private sealed class FakeClock(DateTimeOffset start)
    {
        public DateTimeOffset Now { get; private set; } = start;
        public void Advance(TimeSpan delta) => Now = Now.Add(delta);
    }

    private sealed class StaticOptionsMonitor(FederationOptions value) : IOptionsMonitor<FederationOptions>
    {
        public FederationOptions CurrentValue => value;
        public FederationOptions Get(string? name) => value;
        public IDisposable? OnChange(Action<FederationOptions, string?> listener) => null;
    }

    private sealed class OpenForDomainBreaker(string blockedDomain) : IPeerCircuitBreaker
    {
        public bool IsOpen(string domain) => string.Equals(domain, blockedDomain, StringComparison.Ordinal);
        public void RecordSuccess(string domain) { }
        public void RecordFailure(string domain, string? reason = null) { }
        public (string State, int ConsecutiveFailures, DateTimeOffset? OpenedUntil, string? LastError) GetSnapshot(string domain) => (IsOpen(domain) ? "open" : "closed", IsOpen(domain) ? 1 : 0, null, null);
    }

    private sealed class RichStubScopeFactory(
        IServiceScopeFactory inner,
        IFederationHttpClient http,
        IMeshRoutingTable? routing = null,
        IFederationSigner? signer = null,
        IFederationPeerRegistry? peerRegistry = null,
        IPeerCircuitBreaker? breaker = null) : IServiceScopeFactory
    {
        public IServiceScope CreateScope() => new Scope(inner.CreateScope(), http, routing, signer, peerRegistry, breaker);

        private sealed class Scope(
            IServiceScope inner,
            IFederationHttpClient http,
            IMeshRoutingTable? routing,
            IFederationSigner? signer,
            IFederationPeerRegistry? peerRegistry,
            IPeerCircuitBreaker? breaker) : IServiceScope, IServiceProvider
        {
            public IServiceProvider ServiceProvider => this;
            public object? GetService(Type serviceType)
            {
                if (serviceType == typeof(IFederationHttpClient)) return http;
                if (routing is not null && serviceType == typeof(IMeshRoutingTable)) return routing;
                if (signer is not null && serviceType == typeof(IFederationSigner)) return signer;
                if (peerRegistry is not null && serviceType == typeof(IFederationPeerRegistry)) return peerRegistry;
                if (breaker is not null && serviceType == typeof(IPeerCircuitBreaker)) return breaker;
                return inner.ServiceProvider.GetService(serviceType);
            }
            public void Dispose() => inner.Dispose();
        }
    }

    private sealed class PathRecordingHttpClient(
        Func<string, HttpMethod, string, string?, string?, Task<S2SHttpResult>> handler) : IFederationHttpClient
    {
        public ConcurrentQueue<(string Peer, string Path, string? Body, string? IdempotencyKey)> Calls { get; } = new();

        public Task<S2SHttpResult> SendSignedAsync(string targetPeerDomain, HttpMethod method, string pathAndQuery,
            string? jsonBody = null, string? idempotencyKey = null, CancellationToken ct = default)
        {
            Calls.Enqueue((targetPeerDomain, pathAndQuery, jsonBody, idempotencyKey));
            return handler(targetPeerDomain, method, pathAndQuery, jsonBody, idempotencyKey);
        }

        public Task<S2SBinaryResult> SendSignedBinaryAsync(string targetPeerDomain, HttpMethod method, string pathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null, long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
            CancellationToken ct = default) => throw new NotSupportedException();

        public Task<S2SStreamResult> SendSignedStreamAsync(string targetPeerDomain, HttpMethod method, string pathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null, long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
            CancellationToken ct = default) => throw new NotSupportedException();
    }
}
