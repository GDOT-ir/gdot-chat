using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Identity;
using GdotChat.Application.Options;
using GdotChat.Application.SealedSender;
using GdotChat.Domain.Entities;
using GdotChat.Domain.Enums;
using GdotChat.Infrastructure.Federation;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace GdotChat.Tests.Security;

/// <summary>
/// FEAT-44 (+ FEAT-40 server matrix): Dedicated real-PostgreSQL regression suite verifying all 7
/// SEC-72..78 federated-group invariants directly against PostgreSQL (constraints, transactions,
/// SQL filters, persisted outbox/envelope/route/op counts) plus SendMessageAsync revoked-device
/// authorization boundaries.
/// </summary>
[Collection("Integration")]
public sealed class FederatedGroupSec72To78PostgresTests
{
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
    };

    private readonly GdotChatWebApplicationFactory _baseFactory;

    public FederatedGroupSec72To78PostgresTests(GdotChatWebApplicationFactory baseFactory)
    {
        _baseFactory = baseFactory;
    }

    private sealed class RecordingStubHttp : IFederationHttpClient
    {
        public List<(string Peer, HttpMethod Method, string Path)> Calls { get; } = [];
        public Func<string, HttpMethod, string, string?, Task<S2SHttpResult>>? Handler { get; set; }

        public Task<S2SHttpResult> SendSignedAsync(
            string peerDomain, HttpMethod method, string endpointPathAndQuery,
            string? jsonBody = null, string? idempotencyKey = null, CancellationToken ct = default)
        {
            Calls.Add((peerDomain, method, endpointPathAndQuery));
            if (Handler is not null)
                return Handler(peerDomain, method, endpointPathAndQuery, jsonBody);
            return Task.FromResult(new S2SHttpResult(true, 200, "{}"));
        }

        public Task<S2SBinaryResult> SendSignedBinaryAsync(
            string peerDomain, HttpMethod method, string endpointPathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null,
            long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
            CancellationToken ct = default) =>
            Task.FromResult(new S2SBinaryResult(false, 404, [], ErrorMessage: "stub"));

        public Task<S2SStreamResult> SendSignedStreamAsync(
            string peerDomain, HttpMethod method, string endpointPathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null,
            long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
            CancellationToken ct = default) =>
            Task.FromResult(S2SStreamResult.Failure(404, "stub"));
    }

    private WebApplicationFactory<Program> CreateFactory(
        RecordingStubHttp stub,
        Ed25519FederationSigner peerBSigner,
        Ed25519FederationSigner peerCSigner)
    {
        var serverSeed = RandomNumberGenerator.GetBytes(32);
        return _baseFactory.WithWebHostBuilder(b =>
        {
            b.UseSetting("Federation:Enabled", "true");
            b.UseSetting("Federation:ServerDomain", "home.sec44.test");
            b.UseSetting("Federation:SigningPrivateKeyBase64", Convert.ToBase64String(serverSeed));
            b.UseSetting("Federation:AllowPrivateAddresses", "true");
            b.UseSetting("Federation:OutboxPollIntervalMs", "60000");
            b.UseSetting("Federation:Peers:0:Domain", "peer-b.sec44.test");
            b.UseSetting("Federation:Peers:0:BaseUrl", "http://127.0.0.1:5986");
            b.UseSetting("Federation:Peers:0:PublicKeyBase64", Convert.ToBase64String(peerBSigner.PublicKey));
            b.UseSetting("Federation:Peers:0:Enabled", "true");
            b.UseSetting("Federation:Peers:0:AllowGroups", "true");
            b.UseSetting("Federation:Peers:1:Domain", "peer-c.sec44.test");
            b.UseSetting("Federation:Peers:1:BaseUrl", "http://127.0.0.1:5987");
            b.UseSetting("Federation:Peers:1:PublicKeyBase64", Convert.ToBase64String(peerCSigner.PublicKey));
            b.UseSetting("Federation:Peers:1:Enabled", "true");
            b.UseSetting("Federation:Peers:1:AllowGroups", "true");
            b.UseSetting("RateLimits:FederationSendPermitLimit", "500");
            b.UseSetting("RateLimits:FederationLookupPermitLimit", "500");
            b.UseSetting("RateLimits:GroupMutatePermitLimit", "500");
            b.UseSetting("RateLimits:DeliveryAccessUpdatePermitLimit", "500");
            b.ConfigureServices(services =>
            {
                services.RemoveAll<IFederationHttpClient>();
                services.AddSingleton<IFederationHttpClient>(stub);
            });
        });
    }

    private static HttpRequestMessage SignedS2S(
        Ed25519FederationSigner signer,
        HttpMethod method,
        string pathAndQuery,
        string origin,
        string dest,
        object? payload = null)
    {
        var body = payload is null ? string.Empty : JsonSerializer.Serialize(payload, JsonOpts);
        var bytes = string.IsNullOrEmpty(body) ? [] : Encoding.UTF8.GetBytes(body);
        var req = new HttpRequestMessage(method, pathAndQuery);
        if (bytes.Length > 0)
            req.Content = new ByteArrayContent(bytes) { Headers = { { "Content-Type", "application/json" } } };
        var signed = S2SRequestSigner.Sign(signer, method.Method, pathAndQuery, bytes, origin, dest);
        req.Headers.Add(S2SHeaders.Origin, signed.OriginDomain);
        req.Headers.Add(S2SHeaders.Destination, signed.DestinationDomain);
        req.Headers.Add(S2SHeaders.Timestamp, signed.TimestampMs.ToString());
        req.Headers.Add(S2SHeaders.Nonce, signed.Nonce);
        req.Headers.Add(S2SHeaders.Signature, signed.SignatureBase64);
        return req;
    }

    [Fact]
    public async Task RealPostgres_Sec72To78_AllFederatedGroupInvariantsEnforced()
    {
        var stub = new RecordingStubHttp();
        using var peerBSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        using var peerCSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        using var factory = CreateFactory(stub, peerBSigner, peerCSigner);
        using var anon = factory.CreateClient();

        // Confirm test harness is genuinely backed by PostgreSQL (not InMemory/SQLite).
        using (var dbCheckScope = factory.Services.CreateScope())
        {
            var db = dbCheckScope.ServiceProvider.GetRequiredService<AppDbContext>();
            Assert.True(db.Database.IsNpgsql(), "FEAT-44 regression tests must execute against real PostgreSQL.");
        }

        var suffix = Guid.NewGuid().ToString("N")[..10];
        var admin = await anon.RegisterAsync(TestData.CreateRegisterRequest($"s44_adm_{suffix}"));
        var member = await anon.RegisterAsync(TestData.CreateRegisterRequest($"s44_mem_{suffix}"));
        var outsider = await anon.RegisterAsync(TestData.CreateRegisterRequest($"s44_out_{suffix}"));
        using var adminClient = TestFlows.ClientFor(factory, admin);
        using var memberClient = TestFlows.ClientFor(factory, member);
        using var outsiderClient = TestFlows.ClientFor(factory, outsider);

        var group = await SignedGroup.CreateAsync(adminClient, admin, [member], null);
        var groupKey = RandomNumberGenerator.GetBytes(16);
        var wrongKey = RandomNumberGenerator.GetBytes(16);
        var wrongLenKey = RandomNumberGenerator.GetBytes(32);
        var remoteMemberId = Guid.NewGuid();
        var now = DateTimeOffset.UtcNow;

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var g = await db.ChatGroups.SingleAsync(x => x.Id == group.Id);
            g.DeliveryAccessKeyHash = SenderCertCodec.HashDeliveryAccessKey(groupKey);
            db.FederatedGroupRoutes.AddRange(
                new FederatedGroupRoute
                {
                    Id = Guid.NewGuid(),
                    GroupId = group.Id,
                    HomeServerDomain = "peer-b.sec44.test",
                    RemoteUserId = admin.UserId,
                    RemoteServerDomain = "home.sec44.test",
                    Role = "admin",
                    JoinedAt = now,
                },
                new FederatedGroupRoute
                {
                    Id = Guid.NewGuid(),
                    GroupId = group.Id,
                    HomeServerDomain = "peer-b.sec44.test",
                    RemoteUserId = remoteMemberId,
                    RemoteServerDomain = "peer-b.sec44.test",
                    Role = "member",
                    JoinedAt = now,
                });
            await db.SaveChangesAsync();
        }

        // SEC-72: Rogue peer-c cannot re-anchor an existing group owned by peer-b or inject members.
        var takeoverReq = SignedS2S(peerCSigner, HttpMethod.Post, $"/v1/s2s/groups/{group.Id}/sync", "peer-c.sec44.test", "home.sec44.test",
            new S2SGroupSyncRequest(group.Id, "peer-c.sec44.test", null,
                [new FederatedGroupMemberRouteDto(outsider.UserId, "peer-c.sec44.test", "admin", true)], []));
        Assert.Equal(HttpStatusCode.Forbidden, (await anon.SendAsync(takeoverReq)).StatusCode);

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var routes = await db.FederatedGroupRoutes.AsNoTracking().Where(r => r.GroupId == group.Id).ToListAsync();
            Assert.All(routes, r => Assert.Equal("peer-b.sec44.test", r.HomeServerDomain));
            Assert.DoesNotContain(routes, r => r.RemoteUserId == outsider.UserId);
        }

        // SEC-73: Forged P-256 signature on group sync fails transactionally with zero persisted ops or injected routes.
        var opsBefore = 0;
        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            opsBefore = await db.GroupMembershipOps.AsNoTracking().CountAsync(o => o.GroupId == group.Id);
        }
        var forgedOp = new FederatedGroupOpDto(
            Epoch: 99,
            BodyBase64: Convert.ToBase64String(Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { forged = true }))),
            SignatureBase64: Convert.ToBase64String(RandomNumberGenerator.GetBytes(64)), // negative-sig-test: forged group membership signature rejected
            SignerUserId: admin.UserId,
            SignerDeviceId: admin.DeviceId,
            CreatedAt: now);
        var forgedSync = SignedS2S(peerBSigner, HttpMethod.Post, $"/v1/s2s/groups/{group.Id}/sync", "peer-b.sec44.test", "home.sec44.test",
            new S2SGroupSyncRequest(group.Id, "peer-b.sec44.test", null,
                [new FederatedGroupMemberRouteDto(outsider.UserId, "peer-b.sec44.test", "admin", true)],
                [forgedOp]));
        var forgedRes = await anon.SendAsync(forgedSync);
        Assert.True((int)forgedRes.StatusCode is 400 or 403, $"Expected 400/403 for forged op, got {(int)forgedRes.StatusCode}");

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            Assert.Equal(opsBefore, await db.GroupMembershipOps.AsNoTracking().CountAsync(o => o.GroupId == group.Id));
            Assert.False(await db.FederatedGroupRoutes.AsNoTracking().AnyAsync(r => r.GroupId == group.Id && r.RemoteUserId == outsider.UserId));
        }

        // SEC-74: Per-user route authz & self-domain block on POST /v1/federation/groups/{groupId}/messages.
        var unroutedSend = await adminClient.PostAsJsonAsync($"/v1/federation/groups/{group.Id}/messages",
            new FederatedGroupSendRequest([
                new FederatedGroupMessageEnvelopeDto("peer-c.sec44.test", remoteMemberId, Guid.NewGuid(), 3, TestData.B64(16), ClientMessageId: $"s74u-{suffix}"),
            ]), JsonOpts);
        Assert.Equal(HttpStatusCode.Forbidden, unroutedSend.StatusCode);

        var selfDomainSend = await adminClient.PostAsJsonAsync($"/v1/federation/groups/{group.Id}/messages",
            new FederatedGroupSendRequest([
                new FederatedGroupMessageEnvelopeDto("home.sec44.test", admin.UserId, admin.DeviceId, 3, TestData.B64(16), ClientMessageId: $"s74s-{suffix}"),
            ]), JsonOpts);
        Assert.True((int)selfDomainSend.StatusCode is 400 or 403, $"Self-domain send must fail, got {(int)selfDomainSend.StatusCode}");

        var outsiderSend = await outsiderClient.PostAsJsonAsync($"/v1/federation/groups/{group.Id}/messages",
            new FederatedGroupSendRequest([
                new FederatedGroupMessageEnvelopeDto("peer-b.sec44.test", remoteMemberId, Guid.NewGuid(), 3, TestData.B64(16), ClientMessageId: $"s74o-{suffix}"),
            ]), JsonOpts);
        Assert.True((int)outsiderSend.StatusCode is 403 or 404);

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var badIds = new[] { $"s74u-{suffix}", $"s74s-{suffix}", $"s74o-{suffix}" };
            Assert.Equal(0, await db.FederatedOutbox.AsNoTracking().CountAsync(o => badIds.Contains(o.IdempotencyKey)));
        }

        // SEC-75: Enforce membership + exact 16-byte delivery access key on S2S group delivery.
        var s75Req = SignedS2S(peerBSigner, HttpMethod.Post, $"/v1/s2s/groups/{group.Id}/messages", "peer-b.sec44.test", "home.sec44.test",
            new S2SGroupMessagesRequest("peer-b.sec44.test", [
                new S2SGroupMessageItemDto($"s75-out-{suffix}", outsider.UserId, outsider.DeviceId, 0, TestData.B64(16), Sealed: true, DeliveryAccessKeyBase64: Convert.ToBase64String(groupKey)),
                new S2SGroupMessageItemDto($"s75-miss-{suffix}", admin.UserId, admin.DeviceId, 0, TestData.B64(16), Sealed: true, DeliveryAccessKeyBase64: null),
                new S2SGroupMessageItemDto($"s75-bad-{suffix}", admin.UserId, admin.DeviceId, 0, TestData.B64(16), Sealed: true, DeliveryAccessKeyBase64: Convert.ToBase64String(wrongKey)),
                new S2SGroupMessageItemDto($"s75-len-{suffix}", admin.UserId, admin.DeviceId, 0, TestData.B64(16), Sealed: true, DeliveryAccessKeyBase64: Convert.ToBase64String(wrongLenKey)),
                new S2SGroupMessageItemDto($"s75-ok-{suffix}", admin.UserId, admin.DeviceId, 0, TestData.B64(16), Sealed: true, DeliveryAccessKeyBase64: Convert.ToBase64String(groupKey)),
            ]));
        var s75Res = await anon.SendAsync(s75Req);
        Assert.Equal(HttpStatusCode.OK, s75Res.StatusCode);
        var s75Body = await s75Res.Content.ReadFromJsonAsync<S2SGroupMessagesResponse>(JsonOpts);
        Assert.NotNull(s75Body);
        Assert.Equal(5, s75Body.Results.Count);
        Assert.NotNull(s75Body.Results[0].Error); // outsider
        Assert.Equal("DELIVERY_ACCESS_KEY_REQUIRED", s75Body.Results[1].Error);
        Assert.Equal("DELIVERY_ACCESS_KEY_MISMATCH", s75Body.Results[2].Error);
        Assert.Equal("DELIVERY_ACCESS_KEY_MISMATCH", s75Body.Results[3].Error);
        Assert.Null(s75Body.Results[4].Error);
        Assert.NotNull(s75Body.Results[4].EnvelopeId);

        // SEC-76: Admin-only PUT /v1/groups/{groupId}/delivery-access (member 403, admin 204 persisted).
        var newHashB64 = Convert.ToBase64String(SenderCertCodec.HashDeliveryAccessKey(RandomNumberGenerator.GetBytes(16)));
        var memberPut = await memberClient.PutAsJsonAsync($"/v1/groups/{group.Id}/delivery-access", new UpdateGroupDeliveryAccessRequest(newHashB64), JsonOpts);
        Assert.Equal(HttpStatusCode.Forbidden, memberPut.StatusCode);
        var outsiderPut = await outsiderClient.PutAsJsonAsync($"/v1/groups/{group.Id}/delivery-access", new UpdateGroupDeliveryAccessRequest(newHashB64), JsonOpts);
        Assert.True((int)outsiderPut.StatusCode is 403 or 404);
        var adminPut = await adminClient.PutAsJsonAsync($"/v1/groups/{group.Id}/delivery-access", new UpdateGroupDeliveryAccessRequest(newHashB64), JsonOpts);
        Assert.Equal(HttpStatusCode.NoContent, adminPut.StatusCode);

        // SEC-77: Spoofed homeServerDomain query param is ignored and lying peer response is rejected.
        stub.Handler = (_, _, _, _) => Task.FromResult(new S2SHttpResult(
            true, 200, JsonSerializer.Serialize(new S2SGroupOpsResponse(group.Id, "peer-c.sec44.test", [], []), JsonOpts)));
        var opsRes = await adminClient.GetAsync($"/v1/federation/groups/{group.Id}/ops?homeServerDomain=peer-c.sec44.test");
        Assert.False(opsRes.IsSuccessStatusCode, $"Lying peer response must be rejected, got {(int)opsRes.StatusCode}");
        Assert.All(stub.Calls.Where(c => c.Path.Contains($"/v1/s2s/groups/{group.Id}/ops")), c => Assert.Equal("peer-b.sec44.test", c.Peer));

        // SEC-78: Oversized sync batch (>256 members) rejected with HTTP 400 and zero DB mutations.
        var tooManyMembers = Enumerable.Range(0, 257)
            .Select(_ => new FederatedGroupMemberRouteDto(Guid.NewGuid(), "peer-b.sec44.test", "member", true))
            .ToList();
        var oversizedSync = SignedS2S(peerBSigner, HttpMethod.Post, $"/v1/s2s/groups/{group.Id}/sync", "peer-b.sec44.test", "home.sec44.test",
            new S2SGroupSyncRequest(group.Id, "peer-b.sec44.test", null, tooManyMembers, []));
        var overRes = await anon.SendAsync(oversizedSync);
        Assert.Equal(HttpStatusCode.BadRequest, overRes.StatusCode);

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            Assert.Equal(2, await db.FederatedGroupRoutes.AsNoTracking().CountAsync(r => r.GroupId == group.Id));
        }
    }

    [Fact]
    public async Task RealPostgres_Feat40_SendMessageAsync_BlocksRevokedDeviceAndUnauthorizedGroup()
    {
        var stub = new RecordingStubHttp();
        using var peerBSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        using var peerCSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        using var factory = CreateFactory(stub, peerBSigner, peerCSigner);
        using var anon = factory.CreateClient();

        var suffix = Guid.NewGuid().ToString("N")[..10];
        var alice = await anon.RegisterAsync(TestData.CreateRegisterRequest($"f40_a_{suffix}"));
        var bob = await anon.RegisterAsync(TestData.CreateRegisterRequest($"f40_b_{suffix}"));
        using var aliceClient = TestFlows.ClientFor(factory, alice);
        using var bobClient = TestFlows.ClientFor(factory, bob);

        var aliceGroup = await SignedGroup.CreateAsync(aliceClient, alice, [], null);

        // Cross-user Bob passing Alice's groupId must be denied with zero outbox rows.
        var crossCid = $"f40-cross-{suffix}";
        var crossRes = await bobClient.PostAsJsonAsync("/v1/federation/messages", new FederatedSendMessageRequest(
            RecipientServerDomain: "peer-b.sec44.test",
            RecipientUserId: Guid.NewGuid(),
            RecipientDeviceId: Guid.NewGuid(),
            MessageType: 3,
            CiphertextBase64: TestData.B64(16),
            ClientMessageId: crossCid,
            GroupId: aliceGroup.Id), JsonOpts);
        Assert.True(crossRes.StatusCode is HttpStatusCode.Forbidden or HttpStatusCode.NotFound);

        // Revoke Alice's device in PostgreSQL; subsequent federated send must be rejected.
        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var dev = await db.Devices.SingleAsync(d => d.Id == alice.DeviceId);
            dev.State = DeviceState.Revoked;
            await db.SaveChangesAsync();
        }

        var revokedCid = $"f40-rev-{suffix}";
        var revokedRes = await aliceClient.PostAsJsonAsync("/v1/federation/messages", new FederatedSendMessageRequest(
            RecipientServerDomain: "peer-b.sec44.test",
            RecipientUserId: Guid.NewGuid(),
            RecipientDeviceId: Guid.NewGuid(),
            MessageType: 3,
            CiphertextBase64: TestData.B64(16),
            ClientMessageId: revokedCid), JsonOpts);
        Assert.True(revokedRes.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden,
            $"Revoked device must not send federated messages (got {(int)revokedRes.StatusCode}).");

        Assert.Empty(stub.Calls);
        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            Assert.Equal(0, await db.FederatedOutbox.AsNoTracking().CountAsync(o => o.IdempotencyKey == crossCid || o.IdempotencyKey == revokedCid));
        }
    }
}

