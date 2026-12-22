using System.Net;
using System.Net.Http.Json;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using GdotChat.Application.DTOs;
using GdotChat.Application.Identity;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Application.Services;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Infrastructure.Hubs;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Identity;
using Microsoft.AspNetCore.Http.Connections;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.SignalR;
using Microsoft.AspNetCore.SignalR.Client;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

namespace GdotChat.Tests.Integration;

/// <summary>
/// Unit + integration coverage for SEC-11, SEC-12, SEC-13, and PERF-09.
/// </summary>
[Collection("Integration")]
public sealed class SecurityAndPurgeHardeningTests
{
    private const long H48 = DeviceListValidator.PendingWindowMs;
    private readonly GdotChatWebApplicationFactory _factory;

    public SecurityAndPurgeHardeningTests(GdotChatWebApplicationFactory factory) => _factory = factory;

    // ───────────────────────────── SEC-11 ─────────────────────────────

    [Fact]
    public void SEC11_DeviceConnectionRegistry_EvictsOldestConnection_WhenCapExceeded()
    {
        var opts = Options.Create(new SignalROptions { MaxConnectionsPerDevice = 2 });
        var registry = new DeviceConnectionRegistry(opts);
        var deviceId = Guid.NewGuid();
        var key = deviceId.ToString();

        var c1 = new FakeHubCallerContext("conn-1");
        var c2 = new FakeHubCallerContext("conn-2");
        var c3 = new FakeHubCallerContext("conn-3");
        var c4 = new FakeHubCallerContext("conn-4");

        registry.Add(key, c1);
        registry.Add(key, c2);
        Assert.Equal(2, registry.CountFor(deviceId));
        Assert.False(c1.Aborted);
        Assert.False(c2.Aborted);

        // 3rd connection evicts c1 (oldest)
        registry.Add(key, c3);
        Assert.Equal(2, registry.CountFor(deviceId));
        Assert.True(c1.Aborted);
        Assert.False(c2.Aborted);
        Assert.False(c3.Aborted);

        // 4th connection evicts c2 (next oldest)
        registry.Add(key, c4);
        Assert.Equal(2, registry.CountFor(deviceId));
        Assert.True(c2.Aborted);
        Assert.False(c3.Aborted);
        Assert.False(c4.Aborted);
    }

    [Fact]
    public async Task SEC11_MessageRelayHub_AbortsPendingDevice_AndAllowsAfterActivation()
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        var b = acct.NewPhone();
        var t = acct.NextIssuedAt();
        var v2 = acct.SignDsk(
            acct.Body(2, [.. acct.Carried(), acct.Entry(b, acct.Endorse(a, b), 2, pending: true, activatesAt: t + H48)], issuedAt: t),
            a);
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v2, b.Bundle())).StatusCode);
        var pendingAuth = await ChallengeKit.LoginAsync(_factory, b);

        var registry = _factory.Services.GetRequiredService<DeviceConnectionRegistry>();
        await using (var pendingHub = BuildHub(_factory, pendingAuth.AccessToken))
        {
            var closed = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            pendingHub.Closed += _ => { closed.TrySetResult(true); return Task.CompletedTask; };

            var startEx = await Record.ExceptionAsync(() => pendingHub.StartAsync());
            if (startEx is null)
            {
                var finished = await Task.WhenAny(closed.Task, Task.Delay(TimeSpan.FromSeconds(10)));
                Assert.Same(closed.Task, finished);
            }

            Assert.Equal(0, registry.CountFor(pendingAuth.DeviceId));
        }

        // Activate device B -> SignalR connection now stays open and registered.
        var pendingEntry = acct.Current!.List.Devices.Single(d => d.DeviceId == b.Id);
        var v3 = acct.SignMik(acct.Body(3, [.. acct.Carried(b.Id), pendingEntry with { State = DeviceListDeviceState.ACTIVE }]));
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v3)).StatusCode);

        await using var activeHub = BuildHub(_factory, pendingAuth.AccessToken);
        await activeHub.StartAsync();
        await WaitForCountAsync(registry, pendingAuth.DeviceId, 1);
        Assert.Equal(HubConnectionState.Connected, activeHub.State);
    }

    [Fact]
    public async Task SEC11_MessageRelayHub_EnforcesPerDeviceCap_AndSetsReceiveSizeLimit()
    {
        using var cappedFactory = _factory.WithWebHostBuilder(builder =>
        {
            builder.UseSetting("SignalR:MaxConnectionsPerDevice", "2");
            builder.UseSetting("SignalR:MaximumReceiveMessageSizeBytes", "16384");
        });

        var hubOptions = cappedFactory.Services.GetRequiredService<IOptions<HubOptions>>().Value;
        Assert.Equal(16 * 1024, hubOptions.MaximumReceiveMessageSize);

        using var anon = cappedFactory.CreateClient();
        var user = await anon.RegisterAsync();
        var registry = cappedFactory.Services.GetRequiredService<DeviceConnectionRegistry>();
        Assert.Equal(2, registry.MaxConnectionsPerDevice);

        await using var h1 = BuildHub(cappedFactory, user.AccessToken);
        await using var h2 = BuildHub(cappedFactory, user.AccessToken);
        await using var h3 = BuildHub(cappedFactory, user.AccessToken);

        var h1Closed = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        h1.Closed += _ => { h1Closed.TrySetResult(true); return Task.CompletedTask; };

        await h1.StartAsync();
        await WaitForCountAsync(registry, user.DeviceId, 1);
        await h2.StartAsync();
        await WaitForCountAsync(registry, user.DeviceId, 2);

        // 3rd connection must evict h1 and keep count at 2.
        await h3.StartAsync();
        var winner = await Task.WhenAny(h1Closed.Task, Task.Delay(TimeSpan.FromSeconds(10)));
        Assert.Same(h1Closed.Task, winner);
        await WaitForCountAsync(registry, user.DeviceId, 2);
        Assert.Equal(HubConnectionState.Connected, h2.State);
        Assert.Equal(HubConnectionState.Connected, h3.State);
    }

    // ───────────────────────────── SEC-12 ─────────────────────────────

    [Fact]
    public async Task SEC12_AnonymousKtAndUpdatesEndpoints_EnforcePerIpRateLimits_AndAsyncManifestRead()
    {
        var tempUpdatesDir = Path.Combine(Path.GetTempPath(), $"gdot-sec12-updates-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempUpdatesDir);
        try
        {
            await File.WriteAllTextAsync(
                Path.Combine(tempUpdatesDir, "manifest.json"),
                """{"versionCode":1,"versionName":"0.4.0"}""");
            await File.WriteAllBytesAsync(
                Path.Combine(tempUpdatesDir, "gdot-chat-1.apk"),
                Encoding.UTF8.GetBytes("fake-apk-bytes"));

            using var limitedFactory = _factory.WithWebHostBuilder(builder =>
            {
                builder.UseSetting("Updates:Directory", tempUpdatesDir);
                builder.UseSetting("RateLimits:KtPublicPermitLimit", "2");
                builder.UseSetting("RateLimits:KtPublicWindowSeconds", "3600");
                builder.UseSetting("RateLimits:KtWitnessPermitLimit", "1");
                builder.UseSetting("RateLimits:KtWitnessWindowSeconds", "3600");
                builder.UseSetting("RateLimits:UpdatesManifestPermitLimit", "2");
                builder.UseSetting("RateLimits:UpdatesManifestWindowSeconds", "3600");
                builder.UseSetting("RateLimits:UpdatesApkPermitLimit", "1");
                builder.UseSetting("RateLimits:UpdatesApkWindowSeconds", "3600");
            });

            using var client = limitedFactory.CreateClient();

            // 1. kt-public (limit 2)
            Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/v1/kt/public-key")).StatusCode);
            Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/v1/kt/public-head")).StatusCode);
            Assert.Equal(HttpStatusCode.TooManyRequests, (await client.GetAsync("/v1/kt/public-key")).StatusCode);

            // 2. kt-witness (limit 1)
            var badWitnessPayload = new SubmitKtCosignatureRequest("unknown-witness", 1, "AAAA", 0, 0, "AAAA");
            var firstWitness = await client.PostAsJsonAsync("/v1/witnesses/cosignatures", badWitnessPayload);
            Assert.NotEqual(HttpStatusCode.TooManyRequests, firstWitness.StatusCode);
            var secondWitness = await client.PostAsJsonAsync("/v1/witnesses/cosignatures", badWitnessPayload);
            Assert.Equal(HttpStatusCode.TooManyRequests, secondWitness.StatusCode);

            // 3. updates-manifest (limit 2, async File.ReadAllTextAsync)
            var m1 = await client.GetAsync("/v1/updates/manifest");
            Assert.Equal(HttpStatusCode.OK, m1.StatusCode);
            Assert.Contains("0.4.0", await m1.Content.ReadAsStringAsync(), StringComparison.Ordinal);
            Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/v1/updates/manifest")).StatusCode);
            Assert.Equal(HttpStatusCode.TooManyRequests, (await client.GetAsync("/v1/updates/manifest")).StatusCode);

            // 4. updates-apk (limit 1)
            var apk1 = await client.GetAsync("/v1/updates/apk/1");
            Assert.Equal(HttpStatusCode.OK, apk1.StatusCode);
            Assert.Equal(HttpStatusCode.TooManyRequests, (await client.GetAsync("/v1/updates/apk/1")).StatusCode);
        }
        finally
        {
            if (Directory.Exists(tempUpdatesDir))
                Directory.Delete(tempUpdatesDir, recursive: true);
        }
    }

    // ───────────────────────────── SEC-13 ─────────────────────────────

    [Fact]
    public async Task SEC13_PendingDevice_Gets403DevicePending_OnGroupsAndAttachmentsEndpoints()
    {
        var (acct, a) = await IdentityApi.RegisterAsync(_factory);
        using var _ = acct;
        var b = acct.NewPhone();
        var t = acct.NextIssuedAt();
        var v2 = acct.SignDsk(
            acct.Body(2, [.. acct.Carried(), acct.Entry(b, acct.Endorse(a, b), 2, pending: true, activatesAt: t + H48)], issuedAt: t),
            a);
        Assert.Equal(HttpStatusCode.OK, (await IdentityApi.SubmitAndAcceptAsync(_factory, acct, v2, b.Bundle())).StatusCode);
        var pendingAuth = await ChallengeKit.LoginAsync(_factory, b);
        using var pendingClient = TestFlows.ClientFor(_factory, pendingAuth);

        var randomGroupId = Guid.NewGuid();
        var randomUserId = Guid.NewGuid();
        var randomAttachmentId = Guid.NewGuid();

        var requests = new (string Name, Func<Task<HttpResponseMessage>> Send)[]
        {
            ("Groups.RemoveMember", () => pendingClient.PostAsJsonAsync(
                $"/v1/groups/{randomGroupId}/members/remove",
                new RemoveGroupMemberRequest(randomUserId, null))),
            ("Groups.Leave", () => pendingClient.PostAsJsonAsync(
                $"/v1/groups/{randomGroupId}/leave",
                new LeaveGroupRequest(null))),
            ("Attachments.PutChunk", () => pendingClient.PutAsync(
                $"/v1/attachments/{randomAttachmentId}/chunks/0",
                new ByteArrayContent([1, 2, 3, 4]))),
            ("Attachments.GetStatus", () => pendingClient.GetAsync(
                $"/v1/attachments/{randomAttachmentId}")),
            ("Attachments.Complete", () => pendingClient.PostAsync(
                $"/v1/attachments/{randomAttachmentId}/complete",
                null)),
            ("Attachments.GetChunk", () => pendingClient.GetAsync(
                $"/v1/attachments/{randomAttachmentId}/chunks/0")),
            ("Attachments.DownloadComplete", () => pendingClient.PostAsync(
                $"/v1/attachments/{randomAttachmentId}/download-complete",
                null)),
            ("Attachments.Delete", () => pendingClient.DeleteAsync(
                $"/v1/attachments/{randomAttachmentId}")),
        };

        foreach (var (name, send) in requests)
        {
            var res = await send();
            var body = await res.Content.ReadAsStringAsync();
            Assert.True(
                res.StatusCode == HttpStatusCode.Forbidden && body.Contains("DEVICE_PENDING", StringComparison.Ordinal),
                $"Expected 403 DEVICE_PENDING on {name}, got {(int)res.StatusCode}: {body}");
        }
    }

    // ───────────────────────────── PERF-09 ─────────────────────────────

    [Fact]
    public async Task PERF09_AttachmentModel_HasLeadingExpiresAtIndex()
    {
        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var entityType = db.Model.FindEntityType(typeof(Attachment));
        Assert.NotNull(entityType);

        var hasLeadingExpiresAt = entityType!.GetIndexes()
            .Any(idx => idx.Properties.Count >= 1 && idx.Properties[0].Name == nameof(Attachment.ExpiresAt));
        Assert.True(hasLeadingExpiresAt, "Attachment entity must have a leading index on ExpiresAt");
    }

    [Fact]
    public async Task PERF09_AttachmentService_PurgeExpiredAsync_Batches_RetainsFailedMinioForRetry_AndPurgesTokens()
    {
        using var anon = _factory.CreateClient();
        var sender = await anon.RegisterAsync();
        var recipient = await anon.RegisterAsync();

        var expiredIds = new List<Guid>();
        var liveId = Guid.NewGuid();
        var expiredTokenIds = new List<Guid>();
        var liveTokenId = Guid.NewGuid();

        await using (var seedScope = _factory.Services.CreateAsyncScope())
        {
            var db = seedScope.ServiceProvider.GetRequiredService<DbContext>();
            for (var i = 0; i < 5; i++)
            {
                var id = Guid.NewGuid();
                expiredIds.Add(id);
                db.Set<Attachment>().Add(new Attachment
                {
                    Id = id,
                    SenderDeviceId = sender.DeviceId,
                    RecipientUserId = recipient.UserId,
                    PlainSizeBytes = 128,
                    ChunkSizeBytes = 4096,
                    ChunkCount = 1,
                    Status = AttachmentStatus.Ready,
                    CreatedAt = DateTimeOffset.UtcNow.AddDays(-10),
                    ExpiresAt = DateTimeOffset.UtcNow.AddMinutes(-(10 - i)),
                });
            }

            db.Set<Attachment>().Add(new Attachment
            {
                Id = liveId,
                SenderDeviceId = sender.DeviceId,
                RecipientUserId = recipient.UserId,
                PlainSizeBytes = 128,
                ChunkSizeBytes = 4096,
                ChunkCount = 1,
                Status = AttachmentStatus.Ready,
                CreatedAt = DateTimeOffset.UtcNow,
                ExpiresAt = DateTimeOffset.UtcNow.AddDays(5),
            });

            for (var i = 0; i < 5; i++)
            {
                var tid = Guid.NewGuid();
                expiredTokenIds.Add(tid);
                db.Set<AnonymousUploadToken>().Add(new AnonymousUploadToken
                {
                    Id = tid,
                    TokenHash = RandomNumberGenerator.GetBytes(32),
                    RecipientUserId = recipient.UserId,
                    MaxSizeBytes = 1024,
                    CreatedAt = DateTimeOffset.UtcNow.AddHours(-5),
                    ExpiresAt = DateTimeOffset.UtcNow.AddMinutes(-(10 - i)),
                });
            }

            db.Set<AnonymousUploadToken>().Add(new AnonymousUploadToken
            {
                Id = liveTokenId,
                TokenHash = RandomNumberGenerator.GetBytes(32),
                RecipientUserId = recipient.UserId,
                MaxSizeBytes = 1024,
                CreatedAt = DateTimeOffset.UtcNow,
                ExpiresAt = DateTimeOffset.UtcNow.AddHours(2),
            });

            await db.SaveChangesAsync();
        }

        var failingId = expiredIds[2];
        var storage = new FaultyAttachmentStorage();
        storage.FailIds.Add(failingId);

        await using (var purgeScope = _factory.Services.CreateAsyncScope())
        {
            var db = purgeScope.ServiceProvider.GetRequiredService<DbContext>();
            var svc = new AttachmentService(
                db,
                storage,
                Options.Create(new AttachmentOptions { PurgeBatchSize = 2 }),
                NullLogger<AttachmentService>.Instance);

            var removed = await svc.PurgeExpiredAsync();
            Assert.True(removed >= 4, $"Expected at least 4 deleted on first pass, got {removed}");
        }

        await using (var verifyScope = _factory.Services.CreateAsyncScope())
        {
            var db = verifyScope.ServiceProvider.GetRequiredService<DbContext>();
            Assert.True(await db.Set<Attachment>().AnyAsync(a => a.Id == failingId));
            foreach (var id in expiredIds.Where(x => x != failingId))
                Assert.False(await db.Set<Attachment>().AnyAsync(a => a.Id == id));
            Assert.True(await db.Set<Attachment>().AnyAsync(a => a.Id == liveId));

            foreach (var tid in expiredTokenIds)
                Assert.False(await db.Set<AnonymousUploadToken>().AnyAsync(t => t.Id == tid));
            Assert.True(await db.Set<AnonymousUploadToken>().AnyAsync(t => t.Id == liveTokenId));
        }

        // Storage recovers -> next purge tick retries and deletes the previously failed row.
        storage.FailIds.Clear();
        await using (var retryScope = _factory.Services.CreateAsyncScope())
        {
            var db = retryScope.ServiceProvider.GetRequiredService<DbContext>();
            var svc = new AttachmentService(
                db,
                storage,
                Options.Create(new AttachmentOptions { PurgeBatchSize = 2 }),
                NullLogger<AttachmentService>.Instance);

            var removedOnRetry = await svc.PurgeExpiredAsync();
            Assert.True(removedOnRetry >= 1);
        }

        await using (var finalScope = _factory.Services.CreateAsyncScope())
        {
            var db = finalScope.ServiceProvider.GetRequiredService<DbContext>();
            Assert.False(await db.Set<Attachment>().AnyAsync(a => a.Id == failingId));
            Assert.True(await db.Set<Attachment>().AnyAsync(a => a.Id == liveId));
        }
    }

    [Fact]
    public async Task PERF09_HistoryBlobService_PurgeExpiredAsync_Batches_AndRetainsFailedMinioForRetry()
    {
        using var anon = _factory.CreateClient();
        var phone = await anon.RegisterAsync();
        var tablet = await TestFlows.LinkSecondDeviceAsync(_factory, phone);

        var expiredIds = new List<Guid>();
        var liveId = Guid.NewGuid();

        await using (var seedScope = _factory.Services.CreateAsyncScope())
        {
            var db = seedScope.ServiceProvider.GetRequiredService<DbContext>();
            for (var i = 0; i < 5; i++)
            {
                var id = Guid.NewGuid();
                expiredIds.Add(id);
                db.Set<HistoryBlob>().Add(new HistoryBlob
                {
                    Id = id,
                    UserId = phone.UserId,
                    SenderDeviceId = phone.DeviceId,
                    RecipientDeviceId = tablet.DeviceId,
                    SizeBytes = 256,
                    ChunkSizeBytes = 4096,
                    ChunkCount = 1,
                    Status = AttachmentStatus.Ready,
                    CreatedAt = DateTimeOffset.UtcNow.AddDays(-2),
                    ExpiresAt = DateTimeOffset.UtcNow.AddMinutes(-(10 - i)),
                });
            }

            db.Set<HistoryBlob>().Add(new HistoryBlob
            {
                Id = liveId,
                UserId = phone.UserId,
                SenderDeviceId = phone.DeviceId,
                RecipientDeviceId = tablet.DeviceId,
                SizeBytes = 256,
                ChunkSizeBytes = 4096,
                ChunkCount = 1,
                Status = AttachmentStatus.Ready,
                CreatedAt = DateTimeOffset.UtcNow,
                ExpiresAt = DateTimeOffset.UtcNow.AddHours(12),
            });

            await db.SaveChangesAsync();
        }

        var failingId = expiredIds[1];
        var storage = new FaultyAttachmentStorage();
        storage.FailIds.Add(failingId);

        await using (var purgeScope = _factory.Services.CreateAsyncScope())
        {
            var db = purgeScope.ServiceProvider.GetRequiredService<DbContext>();
            var svc = new HistoryBlobService(
                db,
                storage,
                Options.Create(new HistoryBlobOptions { PurgeBatchSize = 2 }),
                NullLogger<HistoryBlobService>.Instance,
                IdentityClock.System);

            var removed = await svc.PurgeExpiredAsync();
            Assert.True(removed >= 4, $"Expected at least 4 deleted on first pass, got {removed}");
        }

        await using (var verifyScope = _factory.Services.CreateAsyncScope())
        {
            var db = verifyScope.ServiceProvider.GetRequiredService<DbContext>();
            Assert.True(await db.Set<HistoryBlob>().AnyAsync(b => b.Id == failingId));
            foreach (var id in expiredIds.Where(x => x != failingId))
                Assert.False(await db.Set<HistoryBlob>().AnyAsync(b => b.Id == id));
            Assert.True(await db.Set<HistoryBlob>().AnyAsync(b => b.Id == liveId));
        }

        // Storage recovers -> retry deletes the remaining expired row.
        storage.FailIds.Clear();
        await using (var retryScope = _factory.Services.CreateAsyncScope())
        {
            var db = retryScope.ServiceProvider.GetRequiredService<DbContext>();
            var svc = new HistoryBlobService(
                db,
                storage,
                Options.Create(new HistoryBlobOptions { PurgeBatchSize = 2 }),
                NullLogger<HistoryBlobService>.Instance,
                IdentityClock.System);

            var removedOnRetry = await svc.PurgeExpiredAsync();
            Assert.True(removedOnRetry >= 1);
        }

        await using (var finalScope = _factory.Services.CreateAsyncScope())
        {
            var db = finalScope.ServiceProvider.GetRequiredService<DbContext>();
            Assert.False(await db.Set<HistoryBlob>().AnyAsync(b => b.Id == failingId));
            Assert.True(await db.Set<HistoryBlob>().AnyAsync(b => b.Id == liveId));
        }
    }

    // ───────────────────────────── Helpers ─────────────────────────────

    private static HubConnection BuildHub(Microsoft.AspNetCore.Mvc.Testing.WebApplicationFactory<Program> factory, string accessToken) =>
        new HubConnectionBuilder()
            .WithUrl(new Uri(factory.Server.BaseAddress, "/hubs/messages"), o =>
            {
                o.Transports = HttpTransportType.LongPolling;
                o.Headers[GdotChat.Api.Middleware.ClientVersionGateMiddleware.HeaderName] = GdotChat.Api.Middleware.ClientVersionGateMiddleware.DefaultMinVersion;
                o.HttpMessageHandlerFactory = _ => factory.Server.CreateHandler();
                o.AccessTokenProvider = () => Task.FromResult<string?>(accessToken);
            })
            .Build();

    private static async Task WaitForCountAsync(DeviceConnectionRegistry registry, Guid deviceId, int expected)
    {
        var until = DateTime.UtcNow.AddSeconds(10);
        while (registry.CountFor(deviceId) != expected && DateTime.UtcNow < until)
            await Task.Delay(20);
        Assert.Equal(expected, registry.CountFor(deviceId));
    }

    private sealed class FakeHubCallerContext : HubCallerContext
    {
        public FakeHubCallerContext(string connectionId) => ConnectionId = connectionId;
        public bool Aborted { get; private set; }
        public override string ConnectionId { get; }
        public override string? UserIdentifier => null;
        public override ClaimsPrincipal? User => null;
        public override IDictionary<object, object?> Items { get; } = new Dictionary<object, object?>();
        public override IFeatureCollection Features { get; } = new FeatureCollection();
        public override CancellationToken ConnectionAborted => CancellationToken.None;
        public override void Abort() => Aborted = true;
    }

    private sealed class FaultyAttachmentStorage : IAttachmentStorage
    {
        public HashSet<Guid> FailIds { get; } = new();
        public List<Guid> DeletedIds { get; } = new();

        public Task PutChunkAsync(Guid attachmentId, int chunkIndex, Stream ciphertext, long sizeBytes, CancellationToken ct = default) =>
            Task.CompletedTask;

        public Task GetChunkAsync(Guid attachmentId, int chunkIndex, Stream destination, CancellationToken ct = default) =>
            Task.CompletedTask;

        public Task<bool> ChunkExistsAsync(Guid attachmentId, int chunkIndex, CancellationToken ct = default) =>
            Task.FromResult(false);

        public Task<long?> GetChunkSizeAsync(Guid attachmentId, int chunkIndex, CancellationToken ct = default) =>
            Task.FromResult<long?>(null);

        public Task<IReadOnlyList<StoredChunkInfo>> ListChunksAsync(Guid attachmentId, int chunkCount, CancellationToken ct = default) =>
            Task.FromResult<IReadOnlyList<StoredChunkInfo>>([]);

        public Task DeleteAttachmentAsync(Guid attachmentId, int chunkCount, CancellationToken ct = default)
        {
            if (FailIds.Contains(attachmentId))
                throw new InvalidOperationException("Simulated transient MinIO failure");
            DeletedIds.Add(attachmentId);
            return Task.CompletedTask;
        }
    }
}
