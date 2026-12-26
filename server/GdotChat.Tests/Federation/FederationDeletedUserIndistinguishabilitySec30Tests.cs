using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Identity;
using GdotChat.Application.Security;
using GdotChat.Domain.Entities;
using GdotChat.Infrastructure.Federation;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Identity;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.EntityFrameworkCore;
using Xunit;

namespace GdotChat.Tests.Federation;

/// <summary>
/// SEC-30 regression tests: deleted (tombstoned) users must be indistinguishable from
/// never-existing users across S2S and federation endpoints (same status code and JSON body),
/// while preserving the intentional SEC-36 route-retire exception.
/// </summary>
[Collection("Integration")]
public sealed class FederationDeletedUserIndistinguishabilitySec30Tests
{
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
    };

    private readonly GdotChatWebApplicationFactory _baseFactory;

    public FederationDeletedUserIndistinguishabilitySec30Tests(GdotChatWebApplicationFactory baseFactory)
    {
        _baseFactory = baseFactory;
        _sec30PeerPhone = _sec30PeerAcct.NewPhone();
        _sec30PeerList = _sec30PeerAcct.SignMik(_sec30PeerAcct.Body(1, [_sec30PeerAcct.Entry(_sec30PeerPhone, _sec30PeerAcct.MikCert(_sec30PeerPhone), 1)]));
    }

    private sealed class PeerIdentity : IDisposable
    {
        public string Domain { get; }
        public byte[] Seed { get; }
        public Ed25519FederationSigner Signer { get; }
        public string SeedBase64 => Convert.ToBase64String(Seed);
        public string PubSign => Convert.ToBase64String(Signer.PublicKey);

        public PeerIdentity(string domain)
        {
            Domain = domain;
            Seed = RandomNumberGenerator.GetBytes(32);
            Signer = new Ed25519FederationSigner(Seed);
        }

        public void Dispose() => Signer.Dispose();
    }

    private readonly KitAccount _sec30PeerAcct = new();
    private readonly KitDevice _sec30PeerPhone;
    private readonly SignedDeviceList _sec30PeerList;

    private sealed class Sec30StubResolver(KitAccount acct, SignedDeviceList list) : IRemoteDeviceListResolver
    {
        public Task<DeviceListResolutionResult> ResolveAsync(Guid userId, string serverDomain, CancellationToken ct = default) =>
            Task.FromResult(userId == acct.AccountId
                ? DeviceListResolutionResult.Success([new ResolvedDeviceList(1, list.List.IssuedAt, DeviceListHashing.ListHash(list.Body), list.Body, list.List)])
                : DeviceListResolutionResult.Fail(404, "NOT_FOUND"));
    }

    private WebApplicationFactory<Program> CreateServer(PeerIdentity self, params PeerIdentity[] peers)
    {
        return _baseFactory.WithWebHostBuilder(builder =>
        {
            builder.UseSetting("Federation:Enabled", "true");
            builder.UseSetting("Federation:ServerDomain", self.Domain);
            builder.UseSetting("Federation:SigningPrivateKeyBase64", self.SeedBase64);
            builder.UseSetting("Federation:AllowPrivateAddresses", "true");
            builder.ConfigureServices(services =>
            {
                services.RemoveAll<IRemoteDeviceListResolver>();
                services.AddSingleton<IRemoteDeviceListResolver>(new Sec30StubResolver(_sec30PeerAcct, _sec30PeerList));
            });
            builder.UseSetting("Federation:OutboxPollIntervalMs", "60000");
            for (var i = 0; i < peers.Length; i++)
            {
                builder.UseSetting($"Federation:Peers:{i}:Domain", peers[i].Domain);
                builder.UseSetting($"Federation:Peers:{i}:BaseUrl", $"http://127.0.0.1:{7300 + i}");
                builder.UseSetting($"Federation:Peers:{i}:PublicKeyBase64", peers[i].PubSign);
                builder.UseSetting($"Federation:Peers:{i}:Enabled", "true");
            }
        });
    }

    private static HttpRequestMessage SignedGet(PeerIdentity sender, string destDomain, string path)
    {
        var signed = S2SRequestSigner.Sign(sender.Signer, "GET", path, [], sender.Domain, destDomain);
        var req = new HttpRequestMessage(HttpMethod.Get, path);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Origin, signed.OriginDomain);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Destination, signed.DestinationDomain);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Timestamp, signed.TimestampMs.ToString());
        req.Headers.TryAddWithoutValidation(S2SHeaders.Nonce, signed.Nonce);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Signature, signed.SignatureBase64);
        return req;
    }

    private static HttpRequestMessage SignedPost(PeerIdentity sender, string destDomain, string path, object body)
    {
        var bodyBytes = JsonSerializer.SerializeToUtf8Bytes(body, JsonOpts);
        var signed = S2SRequestSigner.Sign(sender.Signer, "POST", path, bodyBytes, sender.Domain, destDomain);
        var req = new HttpRequestMessage(HttpMethod.Post, path) { Content = new ByteArrayContent(bodyBytes) };
        req.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
        req.Headers.TryAddWithoutValidation(S2SHeaders.Origin, signed.OriginDomain);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Destination, signed.DestinationDomain);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Timestamp, signed.TimestampMs.ToString());
        req.Headers.TryAddWithoutValidation(S2SHeaders.Nonce, signed.Nonce);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Signature, signed.SignatureBase64);
        return req;
    }

    private static async Task DeleteAccountAsync(
        WebApplicationFactory<Program> factory,
        AuthResultDto auth,
        string username)
    {
        var (_, phone) = HttpClientExtensions.KitFor(auth.DeviceId);
        using var anon = factory.CreateClient();
        var ch = await ChallengeKit.ChallengeAsync(anon, auth.DeviceId);
        var msg = AccountDeleteChallengeMessage.Build(
            Convert.FromBase64String(ch.NonceBase64),
            auth.UserId,
            auth.DeviceId,
            ch.Origin,
            ch.IssuedAtMs);
        var deleteReq = new DeleteAccountRequest(
            username,
            ch.ChallengeId,
            ch.NonceBase64,
            Convert.ToBase64String(SignedPreKeySignature.Sign(phone.IdentityPrivate, msg)),
            Convert.ToBase64String(phone.SignP256(msg)));

        using var authed = TestFlows.ClientFor(factory, auth);
        using var httpReq = new HttpRequestMessage(HttpMethod.Delete, "/v1/accounts/me")
        {
            Content = JsonContent.Create(deleteReq),
        };
        using var res = await authed.SendAsync(httpReq);
        Assert.Equal(HttpStatusCode.OK, res.StatusCode);
    }

    [Fact]
    public async Task S2S_Endpoints_ReturnIdenticalResponses_ForDeletedAndNonexistentUsers()
    {
        using var home = new PeerIdentity("home.sec30.test");
        using var peer = new PeerIdentity("peer.sec30.test");
        using var factory = CreateServer(home, peer);

        var deletedUsername = $"sec30_del_{Guid.NewGuid():N}"[..22].ToLowerInvariant();
        var missingUsername = $"sec30_mis_{Guid.NewGuid():N}"[..22].ToLowerInvariant();
        var adminUsername = $"sec30_adm_{Guid.NewGuid():N}"[..22].ToLowerInvariant();

        using var setup = factory.CreateClient();
        var deletedAuth = await setup.RegisterAsync(TestData.CreateRegisterRequest(deletedUsername));
        var adminAuth = await setup.RegisterAsync(TestData.CreateRegisterRequest(adminUsername));

        await DeleteAccountAsync(factory, deletedAuth, deletedUsername);

        var missingUserId = Guid.NewGuid();
        var missingDeviceId = Guid.NewGuid();

        using var client = factory.CreateClient();

        // 1. GET /v1/s2s/users/{username}
        using var lookupDel = await client.SendAsync(SignedGet(peer, home.Domain, $"/v1/s2s/users/{deletedUsername}"));
        using var lookupMis = await client.SendAsync(SignedGet(peer, home.Domain, $"/v1/s2s/users/{missingUsername}"));
        Assert.Equal(HttpStatusCode.NotFound, lookupDel.StatusCode);
        Assert.Equal(lookupMis.StatusCode, lookupDel.StatusCode);
        Assert.Equal(await lookupMis.Content.ReadAsStringAsync(), await lookupDel.Content.ReadAsStringAsync());

        // 2. GET /v1/s2s/users/{userId}/prekeys
        using var prekeysDel = await client.SendAsync(SignedGet(peer, home.Domain, $"/v1/s2s/users/{deletedAuth.UserId}/prekeys"));
        using var prekeysMis = await client.SendAsync(SignedGet(peer, home.Domain, $"/v1/s2s/users/{missingUserId}/prekeys"));
        Assert.Equal(HttpStatusCode.NotFound, prekeysDel.StatusCode);
        Assert.Equal(prekeysMis.StatusCode, prekeysDel.StatusCode);
        var prekeysDelBody = await prekeysDel.Content.ReadAsStringAsync();
        var prekeysMisBody = await prekeysMis.Content.ReadAsStringAsync();
        Assert.Equal(prekeysMisBody, prekeysDelBody);
        Assert.Contains("USER_NOT_FOUND", prekeysDelBody);

        // 3. POST /v1/s2s/messages
        var ctB64 = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));
        using var msgDel = await client.SendAsync(SignedPost(peer, home.Domain, "/v1/s2s/messages", new S2SDeliverMessageRequest(
            IdempotencyKey: $"sec30-del-{Guid.NewGuid():N}",
            OriginServerDomain: peer.Domain,
            RecipientUserId: deletedAuth.UserId,
            RecipientDeviceId: deletedAuth.DeviceId,
            MessageType: 2,
            CiphertextBase64: ctB64)));
        using var msgMis = await client.SendAsync(SignedPost(peer, home.Domain, "/v1/s2s/messages", new S2SDeliverMessageRequest(
            IdempotencyKey: $"sec30-mis-{Guid.NewGuid():N}",
            OriginServerDomain: peer.Domain,
            RecipientUserId: missingUserId,
            RecipientDeviceId: missingDeviceId,
            MessageType: 2,
            CiphertextBase64: ctB64)));
        Assert.Equal(HttpStatusCode.NotFound, msgDel.StatusCode);
        Assert.Equal(msgMis.StatusCode, msgDel.StatusCode);
        Assert.Equal(await msgMis.Content.ReadAsStringAsync(), await msgDel.Content.ReadAsStringAsync());

        // 4. POST /v1/s2s/groups/{groupId}/messages
        var groupId = Guid.NewGuid();
        var (adminAcct, _) = HttpClientExtensions.KitFor(adminAuth.DeviceId);
        var genBody = GroupMembershipCodec.Encode(new GroupMembershipCodec.Body(
            groupId, 1, new byte[32], GroupMembershipCodec.Op.Genesis,
            _sec30PeerAcct.AccountId, _sec30PeerPhone.Id, 1,
            [
                new GroupMembershipCodec.MemberPin(_sec30PeerAcct.AccountId, GroupMembershipCodec.Role.Admin, _sec30PeerAcct.MikPublic, peer.Domain),
                new GroupMembershipCodec.MemberPin(adminAuth.UserId, GroupMembershipCodec.Role.Member, adminAcct.MikPublic, home.Domain),
            ], null, null, null));
        var syncGroupForMessages = new S2SGroupSyncRequest(
            groupId,
            peer.Domain,
            null,
            [
                new FederatedGroupMemberRouteDto(_sec30PeerAcct.AccountId, peer.Domain, "admin", true),
                new FederatedGroupMemberRouteDto(adminAuth.UserId, home.Domain, "member", true),
            ],
            [new FederatedGroupOpDto(1, Convert.ToBase64String(genBody), Convert.ToBase64String(_sec30PeerPhone.SignP256(GroupMembershipCodec.SigMessage(genBody))), _sec30PeerAcct.AccountId, _sec30PeerPhone.Id, DateTimeOffset.UtcNow)]);
        using (var seedSync = await client.SendAsync(SignedPost(peer, home.Domain, $"/v1/s2s/groups/{groupId}/sync", syncGroupForMessages)))
            Assert.Equal(HttpStatusCode.OK, seedSync.StatusCode);

        var grpKeyDel = $"sec30-gdel-{Guid.NewGuid():N}"[..24];
        var grpKeyMis = $"sec30-gmis-{Guid.NewGuid():N}"[..24];
        using var grpMsgDel = await client.SendAsync(SignedPost(peer, home.Domain, $"/v1/s2s/groups/{groupId}/messages",
            new S2SGroupMessagesRequest(peer.Domain, [new S2SGroupMessageItemDto(grpKeyDel, deletedAuth.UserId, deletedAuth.DeviceId, 2, ctB64)])));
        using var grpMsgMis = await client.SendAsync(SignedPost(peer, home.Domain, $"/v1/s2s/groups/{groupId}/messages",
            new S2SGroupMessagesRequest(peer.Domain, [new S2SGroupMessageItemDto(grpKeyMis, missingUserId, missingDeviceId, 2, ctB64)])));
        Assert.Equal(HttpStatusCode.OK, grpMsgDel.StatusCode);
        Assert.Equal(grpMsgMis.StatusCode, grpMsgDel.StatusCode);
        var grpDelParsed = (await grpMsgDel.Content.ReadFromJsonAsync<S2SGroupMessagesResponse>(JsonOpts))!;
        var grpMisParsed = (await grpMsgMis.Content.ReadFromJsonAsync<S2SGroupMessagesResponse>(JsonOpts))!;
        Assert.Equal(grpMisParsed.Results[0].EnvelopeId, grpDelParsed.Results[0].EnvelopeId);
        Assert.Equal(grpMisParsed.Results[0].Deduplicated, grpDelParsed.Results[0].Deduplicated);
        Assert.Equal(grpMisParsed.Results[0].Error, grpDelParsed.Results[0].Error);

        // 5. POST /v1/s2s/groups/{groupId}/sync: deleted user gets same response & no GroupMember shadow row
        var syncGroupDel = Guid.NewGuid();
        var syncGroupMis = Guid.NewGuid();
        using var syncDel = await client.SendAsync(SignedPost(peer, home.Domain, $"/v1/s2s/groups/{syncGroupDel}/sync",
            new S2SGroupSyncRequest(syncGroupDel, peer.Domain, null,
                [new FederatedGroupMemberRouteDto(deletedAuth.UserId, home.Domain, "member", true)], [])));
        using var syncMis = await client.SendAsync(SignedPost(peer, home.Domain, $"/v1/s2s/groups/{syncGroupMis}/sync",
            new S2SGroupSyncRequest(syncGroupMis, peer.Domain, null,
                [new FederatedGroupMemberRouteDto(missingUserId, home.Domain, "member", true)], [])));
        // SEC-72/73: unsigned new-group syncs are uniformly rejected with 400 regardless of deleted vs nonexistent user.
        Assert.Equal(HttpStatusCode.BadRequest, syncDel.StatusCode);
        Assert.Equal(syncMis.StatusCode, syncDel.StatusCode);
        Assert.Equal(await syncMis.Content.ReadAsStringAsync(), await syncDel.Content.ReadAsStringAsync());

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            Assert.False(await db.ChatGroups.AnyAsync(g => g.Id == syncGroupDel));
            Assert.False(await db.GroupMembers.AnyAsync(m => m.GroupId == syncGroupDel && m.UserId == deletedAuth.UserId));
        }

        // 6. POST /v1/federation/groups on existing group: deleted local user must NOT trigger MEMBERSHIP_OP_REQUIRED oracle
        using var adminClient = TestFlows.ClientFor(factory, adminAuth);
        var proxyGroupId = Guid.NewGuid();
        using (var createRes = await adminClient.PostAsJsonAsync("/v1/federation/groups", new FederatedGroupSyncRequest(
            proxyGroupId,
            null,
            [new FederatedGroupMemberRouteDto(adminAuth.UserId, home.Domain, "admin", true)],
            [])))
        {
            Assert.Equal(HttpStatusCode.OK, createRes.StatusCode);
        }

        using var proxyDel = await adminClient.PostAsJsonAsync("/v1/federation/groups", new FederatedGroupSyncRequest(
            proxyGroupId,
            null,
            [
                new FederatedGroupMemberRouteDto(adminAuth.UserId, home.Domain, "admin", true),
                new FederatedGroupMemberRouteDto(deletedAuth.UserId, home.Domain, "member", true),
            ],
            []));
        using var proxyMis = await adminClient.PostAsJsonAsync("/v1/federation/groups", new FederatedGroupSyncRequest(
            proxyGroupId,
            null,
            [
                new FederatedGroupMemberRouteDto(adminAuth.UserId, home.Domain, "admin", true),
                new FederatedGroupMemberRouteDto(missingUserId, home.Domain, "member", true),
            ],
            []));
        Assert.Equal(proxyMis.StatusCode, proxyDel.StatusCode);
        Assert.Equal(await proxyMis.Content.ReadAsStringAsync(), await proxyDel.Content.ReadAsStringAsync());
    }

    [Fact]
    public async Task S2S_RouteRetire_IntentionallyStillWorks_ForDeletedUser()
    {
        using var home = new PeerIdentity("home.sec30r.test");
        using var peer = new PeerIdentity("peer.sec30r.test");
        using var factory = CreateServer(home, peer);

        var deletedUsername = $"sec30_rt_{Guid.NewGuid():N}"[..22].ToLowerInvariant();
        using var setup = factory.CreateClient();
        var deletedAuth = await setup.RegisterAsync(TestData.CreateRegisterRequest(deletedUsername));
        var groupId = Guid.NewGuid();
        var now = DateTimeOffset.UtcNow;

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            db.FederatedGroupRoutes.Add(new FederatedGroupRoute
            {
                Id = Guid.NewGuid(),
                GroupId = groupId,
                HomeServerDomain = home.Domain,
                RemoteUserId = deletedAuth.UserId,
                RemoteServerDomain = peer.Domain,
                Role = "member",
                JoinedAt = now,
            });
            await db.SaveChangesAsync();
        }

        await DeleteAccountAsync(factory, deletedAuth, deletedUsername);

        using var client = factory.CreateClient();
        using var retire = await client.SendAsync(SignedPost(
            peer,
            home.Domain,
            $"/v1/s2s/groups/{groupId}/routes/retire",
            new S2SGroupRouteRetireRequest(groupId, deletedAuth.UserId, peer.Domain, now)));

        Assert.Equal(HttpStatusCode.OK, retire.StatusCode);
        var body = (await retire.Content.ReadFromJsonAsync<S2SGroupRouteRetireResponse>(JsonOpts))!;
        Assert.Equal(1, body.RetiredRoutes);
    }

    [Fact]
    public void FederationControllers_SourceGuard_FiltersDeletedUsers()
    {
        var repoRoot = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", "..", ".."));
        var s2sPath = Path.Combine(repoRoot, "GdotChat.Api", "Controllers", "S2SFederationController.cs");
        var proxyPath = Path.Combine(repoRoot, "GdotChat.Api", "Controllers", "FederationProxyController.cs");

        var s2sSrc = File.ReadAllText(s2sPath);
        var proxySrc = File.ReadAllText(proxyPath);

        // Prekeys check must exclude deleted users.
        Assert.Contains("_db.Users.AnyAsync(u => u.Id == userId && !u.IsDeleted", s2sSrc);
        Assert.DoesNotContain("_db.Users.AnyAsync(u => u.Id == userId, ct)", s2sSrc);

        // Group sync and proxy group creation must exclude deleted users.
        Assert.Contains("ownChainIds.Contains(u.Id) && !u.IsDeleted", s2sSrc);
        var verifierSrc = File.ReadAllText(Path.Combine(Path.GetDirectoryName(s2sPath)!, "..", "..", "GdotChat.Application", "Federation", "FederatedGroupSyncVerifier.cs"));
        Assert.Contains("ownIds.Contains(u.Id) && !u.IsDeleted", verifierSrc);
        Assert.Contains("localCandidateIds.Contains(u.Id) && !u.IsDeleted", proxySrc);

        // S2S delivery lookups must exclude deleted users.
        Assert.Contains("d.UserId == request.RecipientUserId && !d.User.IsDeleted", s2sSrc);
        Assert.Contains("recipientDeviceIds.Contains(d.Id) && !d.User.IsDeleted", s2sSrc);
    }
}

