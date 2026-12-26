using System.Collections.Concurrent;
using System.Security.Claims;
using GdotChat.Api.Controllers;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Options;
using GdotChat.Domain.Entities;
using GdotChat.Infrastructure.Federation;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Npgsql;
using Xunit;

namespace GdotChat.Tests.Performance;

/// <summary>
/// Isolated Postgres tests for PERF-38 (FederatedGroupRoutes unique index + concurrent duplicates),
/// PERF-39 (GroupMembers partial unique index + leave/rejoin), and PERF-40 (batched outbox writes
/// before dispatch + SEC-90 GROUP_NOT_SYNCED handling in FederationProxyController.SendGroupMessagesAsync).
/// </summary>
[Collection("Integration")]
public sealed class Perf38To40DbAndOutboxTests
{
    private readonly GdotChatWebApplicationFactory _factory;

    public Perf38To40DbAndOutboxTests(GdotChatWebApplicationFactory factory) => _factory = factory;

    [Fact]
    public async Task Perf38_FederatedGroupRoutes_HasUniqueIndex_NoRedundantPrefix_AndRejectsConcurrentDuplicates()
    {
        var groupId = Guid.NewGuid();
        var userId = Guid.NewGuid();
        var remoteDomain = $"perf38-{Guid.NewGuid():N}.example";
        var now = DateTimeOffset.UtcNow;

        // Verify live Postgres indexes match PERF-38
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var conn = db.Database.GetDbConnection();
            await conn.OpenAsync();
            await using var cmd = conn.CreateCommand();
            cmd.CommandText = "SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'federated_group_routes' ORDER BY indexname;";
            var indexes = new List<(string Name, string Def)>();
            await using (var r = await cmd.ExecuteReaderAsync())
                while (await r.ReadAsync()) indexes.Add((r.GetString(0), r.GetString(1)));

            Assert.DoesNotContain(indexes, i => i.Name == "IX_federated_group_routes_GroupId");
            Assert.Contains(indexes, i =>
                i.Def.Contains("UNIQUE INDEX", StringComparison.OrdinalIgnoreCase) &&
                i.Def.Contains("GroupId") &&
                i.Def.Contains("RemoteUserId") &&
                i.Def.Contains("RemoteServerDomain"));
        }

        // Concurrent duplicate inserts: exactly 1 succeeds, the other fails with unique violation (23505)
        async Task<bool> TryInsertAsync()
        {
            await using var scope = _factory.Services.CreateAsyncScope();
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            db.FederatedGroupRoutes.Add(new FederatedGroupRoute
            {
                Id = Guid.NewGuid(),
                GroupId = groupId,
                HomeServerDomain = "home.perf38.example",
                RemoteUserId = userId,
                RemoteServerDomain = remoteDomain,
                Role = "member",
                JoinedAt = now,
            });
            try
            {
                await db.SaveChangesAsync();
                return true;
            }
            catch (DbUpdateException ex) when (ex.InnerException is PostgresException { SqlState: PostgresErrorCodes.UniqueViolation })
            {
                return false;
            }
        }

        var results = await Task.WhenAll(TryInsertAsync(), TryInsertAsync());
        Assert.Equal(1, results.Count(r => r));
        Assert.Equal(1, results.Count(r => !r));

        await using var cleanup = _factory.Services.CreateAsyncScope();
        var cdb = cleanup.ServiceProvider.GetRequiredService<AppDbContext>();
        Assert.Equal(1, await cdb.FederatedGroupRoutes.CountAsync(r => r.GroupId == groupId && r.RemoteUserId == userId && r.RemoteServerDomain == remoteDomain));
    }

    [Fact]
    public async Task Perf39_GroupMembers_HasPartialUniqueActiveIndex_BlocksActiveDupes_AndAllowsLeaveThenRejoin()
    {
        var suffix = Guid.NewGuid().ToString("N")[..10];
        var userId = Guid.NewGuid();
        var groupId = Guid.NewGuid();
        var now = DateTimeOffset.UtcNow;

        // Verify live Postgres partial unique index exists
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var conn = db.Database.GetDbConnection();
            await conn.OpenAsync();
            await using var cmd = conn.CreateCommand();
            cmd.CommandText = "SELECT indexdef FROM pg_indexes WHERE tablename = 'group_members' AND indexname = 'IX_group_members_GroupId_UserId';";
            var def = (string?)await cmd.ExecuteScalarAsync();
            Assert.NotNull(def);
            Assert.Contains("UNIQUE INDEX", def, StringComparison.OrdinalIgnoreCase);
            Assert.Contains("LeftAt", def);
            Assert.Contains("IS NULL", def, StringComparison.OrdinalIgnoreCase);
        }

        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            db.Users.Add(new User
            {
                Id = userId,
                Username = $"p39_{suffix}",
                CreatedAt = now,
            });
            db.ChatGroups.Add(new ChatGroup
            {
                Id = groupId,
                CreatedByUserId = userId,
                CreatedAt = now,
                LastActivityAt = now,
            });
            db.GroupMembers.Add(new GroupMember
            {
                Id = Guid.NewGuid(),
                GroupId = groupId,
                UserId = userId,
                Role = GroupMemberRole.Admin,
                JoinedAt = now,
            });
            await db.SaveChangesAsync();
        }

        // Second active row must fail with 23505
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            db.GroupMembers.Add(new GroupMember
            {
                Id = Guid.NewGuid(),
                GroupId = groupId,
                UserId = userId,
                Role = GroupMemberRole.Member,
                JoinedAt = now.AddSeconds(1),
            });
            var ex = await Assert.ThrowsAsync<DbUpdateException>(() => db.SaveChangesAsync());
            var pg = Assert.IsType<PostgresException>(ex.InnerException);
            Assert.Equal(PostgresErrorCodes.UniqueViolation, pg.SqlState);
        }

        // Leave, then rejoin via a new active row -> succeeds!
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var row = await db.GroupMembers.SingleAsync(m => m.GroupId == groupId && m.UserId == userId && m.LeftAt == null);
            row.LeftAt = now.AddSeconds(2);
            await db.SaveChangesAsync();

            db.GroupMembers.Add(new GroupMember
            {
                Id = Guid.NewGuid(),
                GroupId = groupId,
                UserId = userId,
                Role = GroupMemberRole.Member,
                JoinedAt = now.AddSeconds(3),
            });
            await db.SaveChangesAsync();
        }

        await using var verify = _factory.Services.CreateAsyncScope();
        var vdb = verify.ServiceProvider.GetRequiredService<AppDbContext>();
        var rows = await vdb.GroupMembers.AsNoTracking().Where(m => m.GroupId == groupId && m.UserId == userId).ToListAsync();
        Assert.Equal(2, rows.Count);
        Assert.Equal(1, rows.Count(r => r.LeftAt == null));
        Assert.Equal(1, rows.Count(r => r.LeftAt != null));
    }

    [Fact]
    public async Task Perf40_SendGroupMessages_PersistsAllOutboxRowsBeforeDispatch_AndClassifiesGroupNotSynced()
    {
        var suffix = Guid.NewGuid().ToString("N")[..10];
        var senderUserId = Guid.NewGuid();
        var senderDeviceId = Guid.NewGuid();
        var groupId = Guid.NewGuid();
        var peerOk = $"ok-{suffix}.perf40.example";
        var peerGns = $"gns-{suffix}.perf40.example";
        var peer403 = $"deny-{suffix}.perf40.example";
        var now = DateTimeOffset.UtcNow;

        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            db.Users.Add(new User { Id = senderUserId, Username = $"p40_{suffix}", CreatedAt = now });
            db.ChatGroups.Add(new ChatGroup { Id = groupId, CreatedByUserId = senderUserId, CreatedAt = now, LastActivityAt = now });
            db.GroupMembers.Add(new GroupMember { Id = Guid.NewGuid(), GroupId = groupId, UserId = senderUserId, Role = GroupMemberRole.Admin, JoinedAt = now });
            foreach (var peer in new[] { peerOk, peerGns, peer403 })
            {
                db.FederatedGroupRoutes.Add(new FederatedGroupRoute
                {
                    Id = Guid.NewGuid(),
                    GroupId = groupId,
                    HomeServerDomain = "home.perf40.example",
                    RemoteUserId = Guid.NewGuid(),
                    RemoteServerDomain = peer,
                    Role = "member",
                    JoinedAt = now,
                });
            }
            await db.SaveChangesAsync();
        }

        // Capture remote user IDs for the request
        List<FederatedGroupRoute> routes;
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            routes = await scope.ServiceProvider.GetRequiredService<AppDbContext>()
                .FederatedGroupRoutes.AsNoTracking().Where(r => r.GroupId == groupId).ToListAsync();
        }

        var rowsPersistedBeforeFirstDispatch = 0;
        var dispatched = false;
        var stub = new StubHttp(async (peer, _) =>
        {
            if (!dispatched)
            {
                dispatched = true;
                await using var checkScope = _factory.Services.CreateAsyncScope();
                rowsPersistedBeforeFirstDispatch = await checkScope.ServiceProvider.GetRequiredService<AppDbContext>()
                    .FederatedOutbox.AsNoTracking()
                    .CountAsync(o => o.EndpointPath == $"/v1/s2s/groups/{groupId}/messages");
            }
            if (peer == peerOk) return new S2SHttpResult(true, 200, "{}");
            if (peer == peerGns) return new S2SHttpResult(false, 403, "{\"error\":\"GROUP_NOT_SYNCED\"}", "Peer returned HTTP 403");
            return new S2SHttpResult(false, 403, "{\"error\":\"GROUP_ROUTE_NOT_AUTHORIZED\"}", "forbidden");
        });

        await using var reqScope = _factory.Services.CreateAsyncScope();
        var reqDb = reqScope.ServiceProvider.GetRequiredService<AppDbContext>();
        var opts = new FederationOptions
        {
            Enabled = true,
            ServerDomain = "home.perf40.example",
            OutboxMaxAttempts = 5,
            OutboxTtlHours = 72,
            Peers =
            [
                new FederationPeerConfig { Domain = peerOk, BaseUrl = "https://ok.invalid", PublicKeyBase64 = Convert.ToBase64String(new byte[32]), Enabled = true },
                new FederationPeerConfig { Domain = peerGns, BaseUrl = "https://gns.invalid", PublicKeyBase64 = Convert.ToBase64String(new byte[32]), Enabled = true },
                new FederationPeerConfig { Domain = peer403, BaseUrl = "https://deny.invalid", PublicKeyBase64 = Convert.ToBase64String(new byte[32]), Enabled = true },
            ],
        };
        var monitor = new StaticOptionsMonitor(opts);
        var controller = new FederationProxyController(
            reqDb,
            monitor,
            new FederationPeerRegistry(monitor),
            stub,
            new FederationDevicePeerRateLimiter(monitor),
            NullLogger<FederationProxyController>.Instance)
        {
            ControllerContext = new ControllerContext
            {
                HttpContext = new DefaultHttpContext
                {
                    User = new ClaimsPrincipal(new ClaimsIdentity(
                    [
                        new Claim(ClaimTypes.NameIdentifier, senderUserId.ToString()),
                        new Claim("sub", senderUserId.ToString()),
                        new Claim("device_id", senderDeviceId.ToString()),
                    ], "Test")),
                },
            },
        };

        var req = new FederatedGroupSendRequest(
            routes.Select(r => new FederatedGroupMessageEnvelopeDto(
                RecipientServerDomain: r.RemoteServerDomain,
                RecipientUserId: r.RemoteUserId,
                RecipientDeviceId: Guid.NewGuid(),
                MessageType: 4,
                CiphertextBase64: Convert.ToBase64String(new byte[] { 1, 2, 3 }),
                Sealed: false,
                ClientMessageId: $"cmsg-{r.RemoteServerDomain}")).ToList());

        var action = await controller.SendGroupMessagesAsync(groupId, req, CancellationToken.None);
        var ok = Assert.IsType<OkObjectResult>(action.Result);
        var resp = Assert.IsType<FederatedGroupSendResponse>(ok.Value);

        // ALL 3 outbox rows were saved in one batch BEFORE the very first S2S HTTP dispatch!
        Assert.Equal(3, rowsPersistedBeforeFirstDispatch);
        Assert.Equal("delivered", resp.Deliveries.Single(d => d.TargetServerDomain == peerOk).Status);
        Assert.Equal("pending", resp.Deliveries.Single(d => d.TargetServerDomain == peerGns).Status);
        Assert.Equal("dead_letter", resp.Deliveries.Single(d => d.TargetServerDomain == peer403).Status);
    }

    private sealed class StaticOptionsMonitor(FederationOptions value) : IOptionsMonitor<FederationOptions>
    {
        public FederationOptions CurrentValue => value;
        public FederationOptions Get(string? name) => value;
        public IDisposable? OnChange(Action<FederationOptions, string?> listener) => null;
    }

    private sealed class StubHttp(Func<string, string, Task<S2SHttpResult>> handler) : IFederationHttpClient
    {
        public Task<S2SHttpResult> SendSignedAsync(string targetPeerDomain, HttpMethod method, string pathAndQuery,
            string? jsonBody = null, string? idempotencyKey = null, CancellationToken ct = default)
            => handler(targetPeerDomain, pathAndQuery);

        public Task<S2SBinaryResult> SendSignedBinaryAsync(string targetPeerDomain, HttpMethod method, string pathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null, long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
            CancellationToken ct = default) => throw new NotSupportedException();

        public Task<S2SStreamResult> SendSignedStreamAsync(string targetPeerDomain, HttpMethod method, string pathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null, long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
            CancellationToken ct = default) => throw new NotSupportedException();
    }
}
