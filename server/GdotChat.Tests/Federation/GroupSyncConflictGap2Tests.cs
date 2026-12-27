using System.Security.Claims;
using GdotChat.Api.Controllers;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Interfaces;
using GdotChat.Application.Options;
using GdotChat.Application.Identity;
using GdotChat.Tests.Identity;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Exceptions;
using GdotChat.Infrastructure.Federation;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Xunit;

namespace GdotChat.Tests.Federation;

/// <summary>
/// GAP 2: verifies PostgreSQL unique-constraint violations (23505) during group sync map cleanly
/// to HTTP 409 GROUP_SYNC_CONFLICT (never 500) with transaction rollback (zero partial writes),
/// and verifies the federated outbox retries HTTP 409 once before dead-lettering.
/// </summary>
[Collection("Integration")]
public sealed class GroupSyncConflictGap2Tests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public GroupSyncConflictGap2Tests(GdotChatWebApplicationFactory factory) => _factory = factory;

    [Fact]
    public async Task FederationProxy_SyncGroupAsync_UniqueViolationRace_Returns409GroupSyncConflict_AndNoPartialWrites()
    {
        var suffix = Guid.NewGuid().ToString("N")[..10];
        var ownDomain = $"home-{suffix}.gap2.example";
        var peerDomain = $"peer-{suffix}.gap2.example";
        using var adminAcct = new KitAccount();
        var adminPhone = adminAcct.NewPhone();
        var adminList = adminAcct.SignMik(adminAcct.Body(1, [adminAcct.Entry(adminPhone, adminAcct.MikCert(adminPhone), 1)]));
        using var extraAcct = new KitAccount();
        var extraPhone = extraAcct.NewPhone();
        var extraList = extraAcct.SignMik(extraAcct.Body(1, [extraAcct.Entry(extraPhone, extraAcct.MikCert(extraPhone), 1)]));
        using var conflictingAcct = new KitAccount();
        var conflictPhone = conflictingAcct.NewPhone();
        var conflictList = conflictingAcct.SignMik(conflictingAcct.Body(1, [conflictingAcct.Entry(conflictPhone, conflictingAcct.MikCert(conflictPhone), 1)]));

        var adminUserId = adminAcct.AccountId;
        var adminDeviceId = adminPhone.Id;
        var conflictingRemoteUserId = conflictingAcct.AccountId;
        var extraRemoteUserId = extraAcct.AccountId;
        var groupId = Guid.NewGuid();
        var now = DateTimeOffset.UtcNow;

        // Seed existing group + admin member + admin device list (no conflicting route yet when controller reads existingRoutes).
        await using (var seedScope = _factory.Services.CreateAsyncScope())
        {
            var db = seedScope.ServiceProvider.GetRequiredService<AppDbContext>();
            db.Users.Add(new User { Id = adminUserId, Username = $"g2_{suffix}", CreatedAt = now });
            db.DeviceLists.Add(new StoredDeviceList
            {
                Id = Guid.NewGuid(),
                UserId = adminUserId,
                Version = 1,
                PrevHash = new byte[32],
                Body = adminList.Body,
                ListHash = DeviceListHashing.ListHash(adminList.Body),
                SignerKind = 1,
                SignedEnvelope = adminList.Body,
                IssuedAtMs = adminList.List.IssuedAt,
                CreatedAt = now,
            });
            db.ChatGroups.Add(new ChatGroup { Id = groupId, CreatedByUserId = adminUserId, CreatedAt = now, LastActivityAt = now });
            db.GroupMembers.Add(new GroupMember { Id = Guid.NewGuid(), GroupId = groupId, UserId = adminUserId, Role = GroupMemberRole.Admin, JoinedAt = now });
            await db.SaveChangesAsync();
        }

        // Interceptor simulates a winning concurrent sync inserting the exact same route right before SaveChanges commits.
        var injected = false;
        var interceptor = new InjectBeforeSaveInterceptor(async () =>
        {
            if (injected) return;
            injected = true;
            await using var racerScope = _factory.Services.CreateAsyncScope();
            var rdb = racerScope.ServiceProvider.GetRequiredService<AppDbContext>();
            rdb.FederatedGroupRoutes.Add(new FederatedGroupRoute
            {
                Id = Guid.NewGuid(),
                GroupId = groupId,
                HomeServerDomain = ownDomain,
                RemoteUserId = conflictingRemoteUserId,
                RemoteServerDomain = peerDomain,
                Role = "member",
                JoinedAt = now,
            });
            await rdb.SaveChangesAsync();
        });

        var raceOpts = new DbContextOptionsBuilder<AppDbContext>()
            .UseNpgsql(_factory.ConnectionString)
            .AddInterceptors(interceptor)
            .Options;

        await using var reqDb = new AppDbContext(raceOpts);
        var fedOpts = new FederationOptions
        {
            Enabled = true,
            ServerDomain = ownDomain,
            Peers = [new FederationPeerConfig { Domain = peerDomain, BaseUrl = "https://peer.invalid", PublicKeyBase64 = Convert.ToBase64String(new byte[32]), Enabled = true }],
        };
        var monitor = new StaticOptionsMonitor(fedOpts);
        var resolver = new StubGap2RemoteResolver((uid, dom) =>
        {
            if (dom == peerDomain && uid == extraRemoteUserId)
                return DeviceListResolutionResult.Success([new ResolvedDeviceList(1, extraList.List.IssuedAt, DeviceListHashing.ListHash(extraList.Body), extraList.Body, extraList.List)]);
            if (dom == peerDomain && uid == conflictingRemoteUserId)
                return DeviceListResolutionResult.Success([new ResolvedDeviceList(1, conflictList.List.IssuedAt, DeviceListHashing.ListHash(conflictList.Body), conflictList.Body, conflictList.List)]);
            return DeviceListResolutionResult.Fail(404, "NOT_FOUND");
        });
        var controller = new FederationProxyController(
            reqDb,
            monitor,
            new FederationPeerRegistry(monitor),
            new NoopHttpClient(),
            new FederationDevicePeerRateLimiter(monitor),
            NullLogger<FederationProxyController>.Instance,
            remoteDeviceListResolver: resolver)
        {
            ControllerContext = new ControllerContext
            {
                HttpContext = new DefaultHttpContext
                {
                    User = new ClaimsPrincipal(new ClaimsIdentity(
                    [
                        new Claim(ClaimTypes.NameIdentifier, adminUserId.ToString()),
                        new Claim("sub", adminUserId.ToString()),
                        new Claim("device_id", adminDeviceId.ToString()),
                    ], "Test")),
                },
            },
        };

        // SEC-97: Supply a valid signed Genesis + Add op chain so the race reaches DB commit.
        var genBody = GroupMembershipCodec.Encode(new GroupMembershipCodec.Body(
            groupId, 1, new byte[32], GroupMembershipCodec.Op.Genesis, adminUserId, adminDeviceId, 1,
            [
                new GroupMembershipCodec.MemberPin(adminUserId, GroupMembershipCodec.Role.Admin, adminAcct.MikPublic, ownDomain),
                new GroupMembershipCodec.MemberPin(extraRemoteUserId, GroupMembershipCodec.Role.Member, extraAcct.MikPublic, peerDomain),
            ], null, null, null));
        var addBody = GroupMembershipCodec.Encode(new GroupMembershipCodec.Body(
            groupId, 2, GroupMembershipCodec.Hash(genBody), GroupMembershipCodec.Op.Add, adminUserId, adminDeviceId, 1,
            null, conflictingRemoteUserId, conflictingAcct.MikPublic, null, peerDomain));
        var genOp = new FederatedGroupOpDto(1, Convert.ToBase64String(genBody),
            Convert.ToBase64String(adminPhone.SignP256(GroupMembershipCodec.SigMessage(genBody))),
            adminUserId, adminDeviceId, now);
        var addOp = new FederatedGroupOpDto(2, Convert.ToBase64String(addBody),
            Convert.ToBase64String(adminPhone.SignP256(GroupMembershipCodec.SigMessage(addBody))),
            adminUserId, adminDeviceId, now);

        var request = new FederatedGroupSyncRequest(
            GroupId: groupId,
            EncryptedMetadataBase64: null,
            Members:
            [
                new FederatedGroupMemberRouteDto(extraRemoteUserId, peerDomain, "member", true),
                new FederatedGroupMemberRouteDto(conflictingRemoteUserId, peerDomain, "member", true),
            ],
            Ops: [genOp, addOp]);

        var action = await controller.SyncGroupAsync(request, CancellationToken.None);
        var conflict = Assert.IsType<ConflictObjectResult>(action.Result);
        Assert.Equal(StatusCodes.Status409Conflict, conflict.StatusCode);
        Assert.Contains(GroupSyncConflictException.DefaultCode, conflict.Value?.ToString() ?? string.Empty);

        // Verify rollback: extraRemoteUserId from the losing sync was NOT partially committed!
        await using var verifyScope = _factory.Services.CreateAsyncScope();
        var vdb = verifyScope.ServiceProvider.GetRequiredService<AppDbContext>();
        var routes = await vdb.FederatedGroupRoutes.AsNoTracking().Where(r => r.GroupId == groupId).ToListAsync();
        Assert.Single(routes);
        Assert.Equal(conflictingRemoteUserId, routes[0].RemoteUserId);
        Assert.DoesNotContain(routes, r => r.RemoteUserId == extraRemoteUserId);
    }

    [Fact]
    public async Task Outbox_Http409_RetriesOnceWithBackoff_ThenDeadLettersOnSecond409()
    {
        var peer = $"c409-{Guid.NewGuid():N}.gap2.example";
        var clock = new FakeClock(new DateTimeOffset(2026, 12, 26, 14, 0, 0, TimeSpan.Zero));
        Guid outboxId;

        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            await db.FederatedOutbox
                .Where(o => o.Status == "pending" || o.Status == "processing")
                .ExecuteUpdateAsync(s => s
                    .SetProperty(o => o.Status, "pending")
                    .SetProperty(o => o.LockedUntil, (DateTimeOffset?)null)
                    .SetProperty(o => o.NextAttemptAt, clock.Now.AddYears(2)));

            outboxId = Guid.NewGuid();
            db.FederatedOutbox.Add(new FederatedOutboxItem
            {
                Id = outboxId,
                IdempotencyKey = $"gap2-{outboxId:N}",
                TargetServerDomain = peer,
                EndpointPath = "/v1/s2s/messages",
                PayloadJson = "{}",
                AttemptCount = 0,
                Status = "pending",
                NextAttemptAt = clock.Now,
                CreatedAt = clock.Now.AddSeconds(-5),
                ExpiresAt = clock.Now.AddHours(72),
            });
            await db.SaveChangesAsync();
        }

        var stub = new Always409HttpClient();
        var worker = new FederatedOutboxWorker(
            new SwapHttpScopeFactory(_factory.Services.GetRequiredService<IServiceScopeFactory>(), stub),
            new StaticOptionsMonitor(new FederationOptions { Enabled = true, OutboxMaxAttempts = 12 }),
            NullLogger<FederatedOutboxWorker>.Instance,
            () => clock.Now);

        // First 409 -> retryable ONCE (pending with 5s backoff)
        await worker.ProcessPendingBatchAsync();
        await using (var v1 = _factory.Services.CreateAsyncScope())
        {
            var row = await v1.ServiceProvider.GetRequiredService<AppDbContext>().FederatedOutbox.AsNoTracking().SingleAsync(o => o.Id == outboxId);
            Assert.Equal("pending", row.Status);
            Assert.Equal(1, row.AttemptCount);
            Assert.Equal(clock.Now.AddSeconds(5), row.NextAttemptAt);
            Assert.Null(row.CompletedAt);
        }

        // Second 409 -> dead_letter immediately (does NOT spin until OutboxMaxAttempts=12)
        clock.Advance(TimeSpan.FromSeconds(5));
        await worker.ProcessPendingBatchAsync();
        await using (var v2 = _factory.Services.CreateAsyncScope())
        {
            var row = await v2.ServiceProvider.GetRequiredService<AppDbContext>().FederatedOutbox.AsNoTracking().SingleAsync(o => o.Id == outboxId);
            Assert.Equal("dead_letter", row.Status);
            Assert.Equal(2, row.AttemptCount);
            Assert.NotNull(row.CompletedAt);
        }
    }

    private sealed class InjectBeforeSaveInterceptor(Func<Task> action) : SaveChangesInterceptor
    {
        public override async ValueTask<InterceptionResult<int>> SavingChangesAsync(
            DbContextEventData eventData,
            InterceptionResult<int> result,
            CancellationToken cancellationToken = default)
        {
            await action();
            return result;
        }
    }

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

    private sealed class SwapHttpScopeFactory(IServiceScopeFactory inner, IFederationHttpClient http) : IServiceScopeFactory
    {
        public IServiceScope CreateScope() => new Scope(inner.CreateScope(), http);
        private sealed class Scope(IServiceScope inner, IFederationHttpClient http) : IServiceScope, IServiceProvider
        {
            public IServiceProvider ServiceProvider => this;
            public object? GetService(Type serviceType) =>
                serviceType == typeof(IFederationHttpClient) ? http : inner.ServiceProvider.GetService(serviceType);
            public void Dispose() => inner.Dispose();
        }
    }

    private sealed class NoopHttpClient : IFederationHttpClient
    {
        public Task<S2SHttpResult> SendSignedAsync(string targetPeerDomain, HttpMethod method, string pathAndQuery,
            string? jsonBody = null, string? idempotencyKey = null, CancellationToken ct = default)
            => Task.FromResult(new S2SHttpResult(true, 200, "{}"));
        public Task<S2SBinaryResult> SendSignedBinaryAsync(string targetPeerDomain, HttpMethod method, string pathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null, long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
            CancellationToken ct = default) => throw new NotSupportedException();
        public Task<S2SStreamResult> SendSignedStreamAsync(string targetPeerDomain, HttpMethod method, string pathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null, long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
            CancellationToken ct = default) => throw new NotSupportedException();
    }

    private sealed class Always409HttpClient : IFederationHttpClient
    {
        public Task<S2SHttpResult> SendSignedAsync(string targetPeerDomain, HttpMethod method, string pathAndQuery,
            string? jsonBody = null, string? idempotencyKey = null, CancellationToken ct = default)
            => Task.FromResult(new S2SHttpResult(false, 409, "{\"error\":\"GROUP_SYNC_CONFLICT\"}", "HTTP 409"));
        public Task<S2SBinaryResult> SendSignedBinaryAsync(string targetPeerDomain, HttpMethod method, string pathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null, long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
            CancellationToken ct = default) => throw new NotSupportedException();
        public Task<S2SStreamResult> SendSignedStreamAsync(string targetPeerDomain, HttpMethod method, string pathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null, long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
            CancellationToken ct = default) => throw new NotSupportedException();
    }
    private sealed class StubGap2RemoteResolver(Func<Guid, string, DeviceListResolutionResult> fn) : IRemoteDeviceListResolver
    {
        public Task<DeviceListResolutionResult> ResolveAsync(Guid userId, string serverDomain, CancellationToken ct = default)
            => Task.FromResult(fn(userId, serverDomain));
    }
}
