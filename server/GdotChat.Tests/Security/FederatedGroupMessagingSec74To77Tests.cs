using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Options;
using GdotChat.Application.SealedSender;
using GdotChat.Domain.Entities;
using GdotChat.Infrastructure.Federation;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Helpers;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace GdotChat.Tests.Security;

/// <summary>
/// Round 2 security regression suite covering SEC-74, SEC-75, SEC-76, SEC-77, and sibling fixes
/// (self-domain rejection, per-user route check, 16-byte raw delivery access key alignment,
/// missing local ChatGroup fail-closed, non-admin vs non-member 403 shape, lying peer validation).
/// </summary>
public sealed class FederatedGroupMessagingSec74To77Tests : IClassFixture<GdotChatWebApplicationFactory>
{
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
    };

    private readonly GdotChatWebApplicationFactory _baseFactory;

    public FederatedGroupMessagingSec74To77Tests(GdotChatWebApplicationFactory baseFactory) => _baseFactory = baseFactory;

    private static string UniqueUser(string prefix) => $"{prefix}_{Guid.NewGuid():N}"[..20];

    private static HttpRequestMessage SignedS2S(
        Ed25519FederationSigner signer,
        HttpMethod method,
        string pathAndQuery,
        string origin,
        string dest,
        string body = "")
    {
        var req = new HttpRequestMessage(method, pathAndQuery);
        var bytes = Encoding.UTF8.GetBytes(body);
        if (method != HttpMethod.Get && method != HttpMethod.Head)
            req.Content = new ByteArrayContent(bytes) { Headers = { { "Content-Type", "application/json" } } };

        var signed = S2SRequestSigner.Sign(signer, method.Method, pathAndQuery, bytes, origin, dest);
        req.Headers.Add(S2SHeaders.Origin, signed.OriginDomain);
        req.Headers.Add(S2SHeaders.Destination, signed.DestinationDomain);
        req.Headers.Add(S2SHeaders.Timestamp, signed.TimestampMs.ToString());
        req.Headers.Add(S2SHeaders.Nonce, signed.Nonce);
        req.Headers.Add(S2SHeaders.Signature, signed.SignatureBase64);
        req.Headers.TryAddWithoutValidation(S2SHeaders.IdempotencyKey, Guid.NewGuid().ToString("N"));
        return req;
    }

    private sealed class PeerStub : IFederationHttpClient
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
            Task.FromResult(new S2SBinaryResult(false, 404, [], ErrorMessage: "not used"));

        public Task<S2SStreamResult> SendSignedStreamAsync(
            string peerDomain, HttpMethod method, string endpointPathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null,
            long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
            CancellationToken ct = default) =>
            Task.FromResult(S2SStreamResult.Failure(404, "not used"));
    }

    private WebApplicationFactory<Program> CreateFactory(PeerStub stub, Ed25519FederationSigner peerSigner)
    {
        var serverSeed = RandomNumberGenerator.GetBytes(32);
        var evilSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        return _baseFactory.WithWebHostBuilder(b =>
        {
            b.UseSetting("Federation:Enabled", "true");
            b.UseSetting("Federation:ServerDomain", "local.r2.test");
            b.UseSetting("Federation:SigningPrivateKeyBase64", Convert.ToBase64String(serverSeed));
            b.UseSetting("Federation:AllowPrivateAddresses", "true");
            b.UseSetting("Federation:OutboxPollIntervalMs", "60000");
            b.UseSetting("Federation:Peers:0:Domain", "peer.r2.test");
            b.UseSetting("Federation:Peers:0:BaseUrl", "http://127.0.0.1:5993");
            b.UseSetting("Federation:Peers:0:PublicKeyBase64", Convert.ToBase64String(peerSigner.PublicKey));
            b.UseSetting("Federation:Peers:0:Enabled", "true");
            b.UseSetting("Federation:Peers:0:AllowGroups", "true");
            b.UseSetting("Federation:Peers:0:AllowRelayTransit", "true");
            b.UseSetting("Federation:Peers:1:Domain", "evil.r2.test");
            b.UseSetting("Federation:Peers:1:BaseUrl", "http://127.0.0.1:5994");
            b.UseSetting("Federation:Peers:1:PublicKeyBase64", Convert.ToBase64String(evilSigner.PublicKey));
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

    [Fact]
    public async Task Sec74_SendGroupMessages_BlocksUnroutedDomain_PerUserMismatch_LeftRoute_AndSelfDomain()
    {
        var stub = new PeerStub();
        var peerSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        using var factory = CreateFactory(stub, peerSigner);
        using var client = factory.CreateClient();

        var sender = await client.RegisterAsync(TestData.CreateRegisterRequest(UniqueUser("s74a")));
        using var auth = TestFlows.ClientFor(factory, sender);
        var groupId = Guid.NewGuid();
        var activeRemoteUser = Guid.NewGuid();
        var leftRemoteUser = Guid.NewGuid();
        var unroutedUser = Guid.NewGuid();

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var now = DateTimeOffset.UtcNow;
            db.ChatGroups.Add(new ChatGroup { Id = groupId, CreatedByUserId = sender.UserId, CreatedAt = now, LastActivityAt = now });
            db.GroupMembers.Add(new GroupMember { Id = Guid.NewGuid(), GroupId = groupId, UserId = sender.UserId, Role = GroupMemberRole.Admin, JoinedAt = now });
            db.FederatedGroupRoutes.AddRange(
                new FederatedGroupRoute { Id = Guid.NewGuid(), GroupId = groupId, HomeServerDomain = "local.r2.test", RemoteUserId = activeRemoteUser, RemoteServerDomain = "peer.r2.test", Role = "member", JoinedAt = now },
                new FederatedGroupRoute { Id = Guid.NewGuid(), GroupId = groupId, HomeServerDomain = "local.r2.test", RemoteUserId = leftRemoteUser, RemoteServerDomain = "peer.r2.test", Role = "member", JoinedAt = now, LeftAt = now });
            await db.SaveChangesAsync();
        }

        // 1. Unrouted server domain -> 403 GROUP_ROUTE_NOT_AUTHORIZED (whole batch rejected)
        var unroutedRes = await auth.PostAsJsonAsync($"/v1/federation/groups/{groupId}/messages",
            new FederatedGroupSendRequest([
                new FederatedGroupMessageEnvelopeDto("peer.r2.test", activeRemoteUser, Guid.NewGuid(), 4, TestData.B64(16)),
                new FederatedGroupMessageEnvelopeDto("evil.r2.test", Guid.NewGuid(), Guid.NewGuid(), 4, TestData.B64(16)),
            ]));
        Assert.Equal(HttpStatusCode.Forbidden, unroutedRes.StatusCode);
        Assert.Contains("GROUP_ROUTE_NOT_AUTHORIZED", await unroutedRes.Content.ReadAsStringAsync());

        // 2. Authorized domain, unrelated RecipientUserId -> 403 GROUP_ROUTE_NOT_AUTHORIZED
        var badUserRes = await auth.PostAsJsonAsync($"/v1/federation/groups/{groupId}/messages",
            new FederatedGroupSendRequest([
                new FederatedGroupMessageEnvelopeDto("peer.r2.test", unroutedUser, Guid.NewGuid(), 4, TestData.B64(16)),
            ]));
        Assert.Equal(HttpStatusCode.Forbidden, badUserRes.StatusCode);
        Assert.Contains("GROUP_ROUTE_NOT_AUTHORIZED", await badUserRes.Content.ReadAsStringAsync());

        // 3. Authorized domain, left member route -> 403 GROUP_ROUTE_NOT_AUTHORIZED
        var leftUserRes = await auth.PostAsJsonAsync($"/v1/federation/groups/{groupId}/messages",
            new FederatedGroupSendRequest([
                new FederatedGroupMessageEnvelopeDto("peer.r2.test", leftRemoteUser, Guid.NewGuid(), 4, TestData.B64(16)),
            ]));
        Assert.Equal(HttpStatusCode.Forbidden, leftUserRes.StatusCode);

        // 4. Self-domain -> 403 SELF_SERVER_DOMAIN_NOT_ALLOWED
        var selfRes = await auth.PostAsJsonAsync($"/v1/federation/groups/{groupId}/messages",
            new FederatedGroupSendRequest([
                new FederatedGroupMessageEnvelopeDto("local.r2.test", sender.UserId, sender.DeviceId, 4, TestData.B64(16)),
            ]));
        Assert.Equal(HttpStatusCode.Forbidden, selfRes.StatusCode);
        Assert.Contains("SELF_SERVER_DOMAIN_NOT_ALLOWED", await selfRes.Content.ReadAsStringAsync());

        // Zero side effects from all 4 rejected requests
        Assert.Empty(stub.Calls);
        using (var verify = factory.Services.CreateScope())
        {
            var db = verify.ServiceProvider.GetRequiredService<AppDbContext>();
            Assert.Equal(0, await db.FederatedOutbox.CountAsync(o => o.EndpointPath.Contains(groupId.ToString())));
        }

        // 5. Valid active (userId, domain) succeeds
        var okRes = await auth.PostAsJsonAsync($"/v1/federation/groups/{groupId}/messages",
            new FederatedGroupSendRequest([
                new FederatedGroupMessageEnvelopeDto("peer.r2.test", activeRemoteUser, Guid.NewGuid(), 4, TestData.B64(16)),
            ]));
        Assert.Equal(HttpStatusCode.OK, okRes.StatusCode);
        Assert.Single(stub.Calls);
    }

    [Fact]
    public async Task Sec75_DeliverGroupMessages_EnforcesMembership_GroupAndDeviceAccessKeys_AndNotSyncedFailClosed()
    {
        var stub = new PeerStub();
        var peerSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        using var factory = CreateFactory(stub, peerSigner);
        using var client = factory.CreateClient();

        var memberKeyed = await client.RegisterAsync(TestData.CreateRegisterRequest(UniqueUser("s75m1")));
        var memberOpen = await client.RegisterAsync(TestData.CreateRegisterRequest(UniqueUser("s75m2")));
        var leftMember = await client.RegisterAsync(TestData.CreateRegisterRequest(UniqueUser("s75l")));
        var outsider = await client.RegisterAsync(TestData.CreateRegisterRequest(UniqueUser("s75o")));

        var groupKey = RandomNumberGenerator.GetBytes(16);
        var deviceKey = RandomNumberGenerator.GetBytes(16);
        var wrongKey = RandomNumberGenerator.GetBytes(16);
        var wrongLenKey = RandomNumberGenerator.GetBytes(32);

        var groupId = Guid.NewGuid();
        var unsyncedGroupId = Guid.NewGuid();

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var now = DateTimeOffset.UtcNow;
            db.ChatGroups.Add(new ChatGroup
            {
                Id = groupId,
                CreatedByUserId = memberKeyed.UserId,
                CreatedAt = now,
                LastActivityAt = now,
                DeliveryAccessKeyHash = SenderCertCodec.HashDeliveryAccessKey(groupKey),
            });
            db.GroupMembers.AddRange(
                new GroupMember { Id = Guid.NewGuid(), GroupId = groupId, UserId = memberKeyed.UserId, Role = GroupMemberRole.Admin, JoinedAt = now },
                new GroupMember { Id = Guid.NewGuid(), GroupId = groupId, UserId = memberOpen.UserId, Role = GroupMemberRole.Member, JoinedAt = now },
                new GroupMember { Id = Guid.NewGuid(), GroupId = groupId, UserId = leftMember.UserId, Role = GroupMemberRole.Member, JoinedAt = now, LeftAt = now });
            db.FederatedGroupRoutes.AddRange(
                new FederatedGroupRoute { Id = Guid.NewGuid(), GroupId = groupId, HomeServerDomain = "peer.r2.test", RemoteUserId = memberKeyed.UserId, RemoteServerDomain = "local.r2.test", Role = "admin", JoinedAt = now },
                new FederatedGroupRoute { Id = Guid.NewGuid(), GroupId = unsyncedGroupId, HomeServerDomain = "peer.r2.test", RemoteUserId = memberKeyed.UserId, RemoteServerDomain = "local.r2.test", Role = "admin", JoinedAt = now });

            var devKeyed = await db.Devices.SingleAsync(d => d.Id == memberKeyed.DeviceId);
            devKeyed.AllowUnidentifiedFromAnyone = false;
            devKeyed.DeliveryAccessKeyHash = SenderCertCodec.HashDeliveryAccessKey(deviceKey);

            var devOpen = await db.Devices.SingleAsync(d => d.Id == memberOpen.DeviceId);
            devOpen.AllowUnidentifiedFromAnyone = true;
            await db.SaveChangesAsync();
        }

        // 1. No local ChatGroup row -> 403 GROUP_NOT_SYNCED
        var unsyncedBody = JsonSerializer.Serialize(new S2SGroupMessagesRequest("peer.r2.test", [
            new S2SGroupMessageItemDto("u1-" + Guid.NewGuid().ToString("N")[..8], memberKeyed.UserId, memberKeyed.DeviceId, 4, TestData.B64(16)),
        ]), JsonOpts);
        using (var req = SignedS2S(peerSigner, HttpMethod.Post, $"/v1/s2s/groups/{unsyncedGroupId}/messages", "peer.r2.test", "local.r2.test", unsyncedBody))
        {
            var res = await client.SendAsync(req);
            Assert.Equal(HttpStatusCode.Forbidden, res.StatusCode);
            Assert.Contains("GROUP_NOT_SYNCED", await res.Content.ReadAsStringAsync());
        }

        // 2. Mixed batch testing membership + sealed access-key modes
        var batchBody = JsonSerializer.Serialize(new S2SGroupMessagesRequest("peer.r2.test", [
            new S2SGroupMessageItemDto("ok-grp", memberKeyed.UserId, memberKeyed.DeviceId, 0, TestData.B64(24), Sealed: true, DeliveryAccessKeyBase64: Convert.ToBase64String(groupKey)),
            new S2SGroupMessageItemDto("ok-dev", memberKeyed.UserId, memberKeyed.DeviceId, 0, TestData.B64(24), Sealed: true, DeliveryAccessKeyBase64: Convert.ToBase64String(deviceKey)),
            new S2SGroupMessageItemDto("ok-open", memberOpen.UserId, memberOpen.DeviceId, 0, TestData.B64(24), Sealed: true, DeliveryAccessKeyBase64: null),
            new S2SGroupMessageItemDto("bad-missing", memberKeyed.UserId, memberKeyed.DeviceId, 0, TestData.B64(24), Sealed: true, DeliveryAccessKeyBase64: null),
            new S2SGroupMessageItemDto("bad-wrong", memberKeyed.UserId, memberKeyed.DeviceId, 0, TestData.B64(24), Sealed: true, DeliveryAccessKeyBase64: Convert.ToBase64String(wrongKey)),
            new S2SGroupMessageItemDto("bad-len", memberKeyed.UserId, memberKeyed.DeviceId, 0, TestData.B64(24), Sealed: true, DeliveryAccessKeyBase64: Convert.ToBase64String(wrongLenKey)),
            new S2SGroupMessageItemDto("bad-outsider", outsider.UserId, outsider.DeviceId, 4, TestData.B64(24), Sealed: false),
            new S2SGroupMessageItemDto("bad-left", leftMember.UserId, leftMember.DeviceId, 4, TestData.B64(24), Sealed: false),
        ]), JsonOpts);

        using (var req = SignedS2S(peerSigner, HttpMethod.Post, $"/v1/s2s/groups/{groupId}/messages", "peer.r2.test", "local.r2.test", batchBody))
        {
            var res = await client.SendAsync(req);
            Assert.Equal(HttpStatusCode.OK, res.StatusCode);
            var parsed = (await res.Content.ReadFromJsonAsync<S2SGroupMessagesResponse>(JsonOpts))!;
            var byKey = parsed.Results.ToDictionary(r => r.IdempotencyKey);

            Assert.Null(byKey["ok-grp"].Error);
            Assert.NotNull(byKey["ok-grp"].EnvelopeId);
            Assert.Null(byKey["ok-dev"].Error);
            Assert.NotNull(byKey["ok-dev"].EnvelopeId);
            Assert.Null(byKey["ok-open"].Error);
            Assert.NotNull(byKey["ok-open"].EnvelopeId);

            Assert.Equal("DELIVERY_ACCESS_KEY_REQUIRED", byKey["bad-missing"].Error);
            Assert.Equal("DELIVERY_ACCESS_KEY_MISMATCH", byKey["bad-wrong"].Error);
            Assert.Equal("DELIVERY_ACCESS_KEY_MISMATCH", byKey["bad-len"].Error);
            Assert.Equal("RECIPIENT_NOT_IN_GROUP", byKey["bad-outsider"].Error);
            Assert.Equal("RECIPIENT_NOT_IN_GROUP", byKey["bad-left"].Error);
        }

        // 3. 1:1 DeliverMessageCoreAsync raw key length aligned with 16-byte rule
        var bad1to1Key = RandomNumberGenerator.GetBytes(32);
        var bad1to1Hash = SHA256.HashData(Encoding.UTF8.GetBytes("gdot/delivery-key/v1").Concat(bad1to1Key).ToArray());
        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var dev = await db.Devices.SingleAsync(d => d.Id == outsider.DeviceId);
            dev.AllowUnidentifiedFromAnyone = false;
            dev.DeliveryAccessKeyHash = bad1to1Hash;
            await db.SaveChangesAsync();
        }
        var m32 = JsonSerializer.Serialize(new S2SDeliverMessageRequest(
            "k32-" + Guid.NewGuid().ToString("N")[..8], "peer.r2.test", outsider.UserId, outsider.DeviceId, 0,
            TestData.B64(24), Sealed: true, DeliveryAccessKeyBase64: Convert.ToBase64String(bad1to1Key)), JsonOpts);
        using (var req = SignedS2S(peerSigner, HttpMethod.Post, "/v1/s2s/messages", "peer.r2.test", "local.r2.test", m32))
        {
            var res = await client.SendAsync(req);
            Assert.Equal(HttpStatusCode.Forbidden, res.StatusCode);
            Assert.Contains("DELIVERY_ACCESS_KEY_MISMATCH", await res.Content.ReadAsStringAsync());
        }

        // 16-byte key accepted on 1:1
        var ok1to1 = JsonSerializer.Serialize(new S2SDeliverMessageRequest(
            "k16-" + Guid.NewGuid().ToString("N")[..8], "peer.r2.test", memberKeyed.UserId, memberKeyed.DeviceId, 0,
            TestData.B64(24), Sealed: true, DeliveryAccessKeyBase64: Convert.ToBase64String(deviceKey)), JsonOpts);
        using (var req = SignedS2S(peerSigner, HttpMethod.Post, "/v1/s2s/messages", "peer.r2.test", "local.r2.test", ok1to1))
        {
            var res = await client.SendAsync(req);
            Assert.Equal(HttpStatusCode.Created, res.StatusCode);
        }
    }

    [Fact]
    public async Task Sec76_UpdateGroupDeliveryAccess_AdminOnly403_AndNoGroupExistenceLeak()
    {
        var stub = new PeerStub();
        var peerSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        using var factory = CreateFactory(stub, peerSigner);
        using var client = factory.CreateClient();

        var admin = await client.RegisterAsync(TestData.CreateRegisterRequest(UniqueUser("s76a")));
        var member = await client.RegisterAsync(TestData.CreateRegisterRequest(UniqueUser("s76m")));
        var outsider = await client.RegisterAsync(TestData.CreateRegisterRequest(UniqueUser("s76o")));
        using var adminAuth = TestFlows.ClientFor(factory, admin);
        using var memberAuth = TestFlows.ClientFor(factory, member);
        using var outsiderAuth = TestFlows.ClientFor(factory, outsider);

        var groupId = Guid.NewGuid();
        var missingGroupId = Guid.NewGuid();
        var origHash = SenderCertCodec.HashDeliveryAccessKey(RandomNumberGenerator.GetBytes(16));
        var newHash = SenderCertCodec.HashDeliveryAccessKey(RandomNumberGenerator.GetBytes(16));

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var now = DateTimeOffset.UtcNow;
            db.ChatGroups.Add(new ChatGroup { Id = groupId, CreatedByUserId = admin.UserId, CreatedAt = now, LastActivityAt = now, DeliveryAccessKeyHash = origHash });
            db.GroupMembers.AddRange(
                new GroupMember { Id = Guid.NewGuid(), GroupId = groupId, UserId = admin.UserId, Role = GroupMemberRole.Admin, JoinedAt = now },
                new GroupMember { Id = Guid.NewGuid(), GroupId = groupId, UserId = member.UserId, Role = GroupMemberRole.Member, JoinedAt = now });
            await db.SaveChangesAsync();
        }

        // Non-admin member -> 403 (never 500), hash untouched
        var memRes = await memberAuth.PutAsJsonAsync($"/v1/groups/{groupId}/delivery-access", new UpdateGroupDeliveryAccessRequest(Convert.ToBase64String(newHash)));
        Assert.Equal(HttpStatusCode.Forbidden, memRes.StatusCode);

        // Non-member on existing group vs missing group -> identical 403 status and body
        var outExist = await outsiderAuth.PutAsJsonAsync($"/v1/groups/{groupId}/delivery-access", new UpdateGroupDeliveryAccessRequest(Convert.ToBase64String(newHash)));
        var outMissing = await outsiderAuth.PutAsJsonAsync($"/v1/groups/{missingGroupId}/delivery-access", new UpdateGroupDeliveryAccessRequest(Convert.ToBase64String(newHash)));
        Assert.Equal(HttpStatusCode.Forbidden, outExist.StatusCode);
        Assert.Equal(outMissing.StatusCode, outExist.StatusCode);
        Assert.Equal(await outMissing.Content.ReadAsStringAsync(), await outExist.Content.ReadAsStringAsync());

        // Hash untouched after non-admin and non-member attempts
        using (var verify = factory.Services.CreateScope())
        {
            var db = verify.ServiceProvider.GetRequiredService<AppDbContext>();
            Assert.Equal(origHash, (await db.ChatGroups.SingleAsync(g => g.Id == groupId)).DeliveryAccessKeyHash);
        }

        // Admin succeeds -> 204 NoContent
        var admRes = await adminAuth.PutAsJsonAsync($"/v1/groups/{groupId}/delivery-access", new UpdateGroupDeliveryAccessRequest(Convert.ToBase64String(newHash)));
        Assert.Equal(HttpStatusCode.NoContent, admRes.StatusCode);
        using (var verify = factory.Services.CreateScope())
        {
            var db = verify.ServiceProvider.GetRequiredService<AppDbContext>();
            Assert.Equal(newHash, (await db.ChatGroups.SingleAsync(g => g.Id == groupId)).DeliveryAccessKeyHash);
        }
    }

    [Fact]
    public async Task Sec77_GetGroupOps_RejectsLyingPeerResponse_WithWrongGroupIdOrHomeServerDomain()
    {
        var stub = new PeerStub();
        var peerSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        using var factory = CreateFactory(stub, peerSigner);
        using var client = factory.CreateClient();

        var member = await client.RegisterAsync(TestData.CreateRegisterRequest(UniqueUser("s77m")));
        using var auth = TestFlows.ClientFor(factory, member);
        var groupId = Guid.NewGuid();

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var now = DateTimeOffset.UtcNow;
            db.ChatGroups.Add(new ChatGroup { Id = groupId, CreatedByUserId = member.UserId, CreatedAt = now, LastActivityAt = now });
            db.GroupMembers.Add(new GroupMember { Id = Guid.NewGuid(), GroupId = groupId, UserId = member.UserId, Role = GroupMemberRole.Member, JoinedAt = now });
            db.FederatedGroupRoutes.Add(new FederatedGroupRoute
            {
                Id = Guid.NewGuid(),
                GroupId = groupId,
                HomeServerDomain = "peer.r2.test",
                RemoteUserId = member.UserId,
                RemoteServerDomain = "local.r2.test",
                Role = "member",
                JoinedAt = now,
            });
            await db.SaveChangesAsync();
        }

        // 1. Lying peer returns wrong HomeServerDomain -> 502 INVALID_PEER_RESPONSE (evil.r2.test never called)
        stub.Handler = (_, _, _, _) => Task.FromResult(new S2SHttpResult(true, 200,
            JsonSerializer.Serialize(new S2SGroupOpsResponse(groupId, "evil.r2.test", [], [], false, null), JsonOpts)));
        var badHomeRes = await auth.GetAsync($"/v1/federation/groups/{groupId}/ops?homeServerDomain=evil.r2.test");
        Assert.Equal(HttpStatusCode.BadGateway, badHomeRes.StatusCode);
        Assert.DoesNotContain(stub.Calls, c => c.Peer == "evil.r2.test");

        // 2. Lying peer returns wrong GroupId -> 502 INVALID_PEER_RESPONSE
        stub.Handler = (_, _, _, _) => Task.FromResult(new S2SHttpResult(true, 200,
            JsonSerializer.Serialize(new S2SGroupOpsResponse(Guid.NewGuid(), "peer.r2.test", [], [], false, null), JsonOpts)));
        var badGroupRes = await auth.GetAsync($"/v1/federation/groups/{groupId}/ops");
        Assert.Equal(HttpStatusCode.BadGateway, badGroupRes.StatusCode);

        // 3. Honest peer returns matching GroupId and HomeServerDomain -> 200 OK
        stub.Handler = (_, _, _, _) => Task.FromResult(new S2SHttpResult(true, 200,
            JsonSerializer.Serialize(new S2SGroupOpsResponse(groupId, "peer.r2.test", [], [], false, null), JsonOpts)));
        var okRes = await auth.GetAsync($"/v1/federation/groups/{groupId}/ops");
        Assert.Equal(HttpStatusCode.OK, okRes.StatusCode);
    }
}
