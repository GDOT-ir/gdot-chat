using GdotChat.Infrastructure.Federation;
using GdotChat.Application.Interfaces;
using System.Collections.Concurrent;
using System.Globalization;
using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Identity;
using GdotChat.Application.Options;
using GdotChat.Domain.Entities;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Helpers;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace GdotChat.Tests.Security;

/// <summary>
/// SEC-82: Fast in-process rogue-peer federation attack harness covering SEC-72..SEC-78 across
/// direct S2S, FederationProxy, GroupsController, and relayed DispatchRelayedInnerAsync paths.
/// </summary>
public sealed class RoguePeerFederationHarnessTests : IClassFixture<GdotChatWebApplicationFactory>
{
    private static readonly JsonSerializerOptions JsonOpts = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase, PropertyNameCaseInsensitive = true };
    private readonly GdotChatWebApplicationFactory _baseFactory;

    public RoguePeerFederationHarnessTests(GdotChatWebApplicationFactory baseFactory) => _baseFactory = baseFactory;

    private sealed class RecordingStubHttp : IFederationHttpClient
    {
        public ConcurrentQueue<(string Peer, string Method, string Path)> Calls { get; } = new();
        public Task<S2SHttpResult> SendSignedAsync(string peer, HttpMethod method, string path, string? json = null, string? key = null, CancellationToken ct = default)
        {
            Calls.Enqueue((peer, method.Method, path));
            return Task.FromResult(new S2SHttpResult(true, 200, JsonSerializer.Serialize(new S2SGroupOpsResponse(path.StartsWith("/v1/s2s/groups/", StringComparison.Ordinal) && path.Length >= "/v1/s2s/groups/".Length + 36 && Guid.TryParseExact(path.AsSpan("/v1/s2s/groups/".Length, 36), "D", out var pg) ? pg : Guid.Empty, peer, [], []), JsonOpts)));
        }
        public Task<S2SBinaryResult> SendSignedBinaryAsync(string peer, HttpMethod method, string path, IReadOnlyDictionary<string, string>? h = null, long maxBytes = 0, CancellationToken ct = default) =>
            Task.FromResult(new S2SBinaryResult(false, 503, [], ErrorMessage: "stub"));
        public Task<S2SStreamResult> SendSignedStreamAsync(string peer, HttpMethod method, string path, IReadOnlyDictionary<string, string>? h = null, long maxBytes = 0, CancellationToken ct = default) =>
            Task.FromResult(S2SStreamResult.Failure(503, "stub"));
    }

    private sealed record PeerEnv(
        WebApplicationFactory<Program> Factory,
        Ed25519FederationSigner GoodPeer,
        Ed25519FederationSigner EvilPeer,
        X25519FederationRelayEncryptionKey ServerRelayKey,
        string ServerRelayPubB64,
        RecordingStubHttp Stub);

    private PeerEnv CreateEnv()
    {
        var serverSeed = RandomNumberGenerator.GetBytes(32);
        var serverRelay = X25519FederationRelayEncryptionKey.FromEd25519Seed(serverSeed);
        var good = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        var evil = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        var stub = new RecordingStubHttp();
        var factory = _baseFactory.WithWebHostBuilder(b =>
        {
            b.UseSetting("Federation:Enabled", "true");
            b.UseSetting("Federation:ServerDomain", "local.test");
            b.UseSetting("Federation:SigningPrivateKeyBase64", Convert.ToBase64String(serverSeed));
            b.UseSetting("Federation:AllowPrivateAddresses", "true");
            b.UseSetting("Federation:OutboxPollIntervalMs", "60000");
            b.UseSetting("Federation:Relay:Enabled", "true");
            b.UseSetting("Federation:Peers:0:Domain", "good.test");
            b.UseSetting("Federation:Peers:0:BaseUrl", "http://127.0.0.1:5991");
            b.UseSetting("Federation:Peers:0:PublicKeyBase64", Convert.ToBase64String(good.PublicKey));
            b.UseSetting("Federation:Peers:0:Enabled", "true");
            b.UseSetting("Federation:Peers:0:AllowRelayTransit", "true");
            b.UseSetting("Federation:Peers:1:Domain", "evil.test");
            b.UseSetting("Federation:Peers:1:BaseUrl", "http://127.0.0.1:5992");
            b.UseSetting("Federation:Peers:1:PublicKeyBase64", Convert.ToBase64String(evil.PublicKey));
            b.UseSetting("Federation:Peers:1:Enabled", "true");
            b.UseSetting("Federation:Peers:1:AllowRelayTransit", "true");
            b.ConfigureServices(services =>
            {
                services.RemoveAll<IFederationHttpClient>();
                services.AddSingleton<IFederationHttpClient>(stub);
            });
        });
        return new PeerEnv(factory, good, evil, serverRelay, Convert.ToBase64String(serverRelay.PublicKey), stub);
    }

    private static HttpRequestMessage SignedS2S(Ed25519FederationSigner signer, HttpMethod method, string path, string origin, string dest, string? body = null)
    {
        var bytes = string.IsNullOrEmpty(body) ? [] : Encoding.UTF8.GetBytes(body);
        var signed = S2SRequestSigner.Sign(signer, method.Method, path, bytes, origin, dest);
        var req = new HttpRequestMessage(method, path);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Origin, signed.OriginDomain);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Destination, signed.DestinationDomain);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Timestamp, signed.TimestampMs.ToString(CultureInfo.InvariantCulture));
        req.Headers.TryAddWithoutValidation(S2SHeaders.Nonce, signed.Nonce);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Signature, signed.SignatureBase64);
        if (bytes.Length > 0) req.Content = new StringContent(body!, Encoding.UTF8, "application/json");
        return req;
    }

    private static HttpRequestMessage SignedRelay(PeerEnv env, Ed25519FederationSigner originSigner, string origin, string targetPath, string innerJson)
    {
        var outer = RelayEnvelopeCrypto.Seal(originSigner, origin, "local.test", env.ServerRelayPubB64, targetPath, innerJson, 3, TimeSpan.FromMinutes(2));
        return SignedS2S(originSigner, HttpMethod.Post, "/v1/s2s/relay", origin, "local.test", JsonSerializer.Serialize(outer, JsonOpts));
    }

    private static byte[] MakeGenesisBody(Guid groupId, Guid adminId, Guid adminDeviceId, string homeDomain, Guid memberId, string memberDomain)
        => GroupMembershipCodec.Encode(new GroupMembershipCodec.Body(
            groupId, 1, new byte[32], GroupMembershipCodec.Op.Genesis, adminId, adminDeviceId, 1,
            [
                new GroupMembershipCodec.MemberPin(adminId, GroupMembershipCodec.Role.Admin, SHA256.HashData(adminId.ToByteArray()), homeDomain),
                new GroupMembershipCodec.MemberPin(memberId, GroupMembershipCodec.Role.Member, SHA256.HashData(memberId.ToByteArray()), memberDomain),
            ],
            null, null, null));

    private static async Task<Guid> SeedLocalGroupAsync(WebApplicationFactory<Program> factory, AuthResultDto admin, AuthResultDto member, string homeDomain, byte[]? accessKeyHash = null)
    {
        var groupId = Guid.NewGuid();
        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var now = DateTimeOffset.UtcNow;
        db.ChatGroups.Add(new ChatGroup { Id = groupId, CreatedByUserId = admin.UserId, CreatedAt = now, LastActivityAt = now, DeliveryAccessKeyHash = accessKeyHash });
        db.GroupMembers.Add(new GroupMember { Id = Guid.NewGuid(), GroupId = groupId, UserId = admin.UserId, Role = GroupMemberRole.Admin, JoinedAt = now });
        db.GroupMembers.Add(new GroupMember { Id = Guid.NewGuid(), GroupId = groupId, UserId = member.UserId, Role = GroupMemberRole.Member, JoinedAt = now });
        db.FederatedGroupRoutes.Add(new FederatedGroupRoute { Id = Guid.NewGuid(), GroupId = groupId, HomeServerDomain = homeDomain, RemoteUserId = Guid.NewGuid(), RemoteServerDomain = "good.test", Role = "member", JoinedAt = now });
        await db.SaveChangesAsync();
        return groupId;
    }

    [Fact]
    public async Task Sec82_SelfTest_GoodPeerControlAndTamperedSignatureRejected401()
    {
        var env = CreateEnv();
        await using var _ = env.Factory;
        using var c = env.Factory.CreateClient();
        var aliceName = $"g_{Guid.NewGuid():N}"[..16]; var alice = await c.RegisterAsync(TestData.CreateRegisterRequest(aliceName));
        using var goodReq = SignedS2S(env.GoodPeer, HttpMethod.Get, $"/v1/s2s/users/{aliceName}", "good.test", "local.test");
        Assert.Equal(HttpStatusCode.OK, (await c.SendAsync(goodReq)).StatusCode);

        using var badReq = SignedS2S(env.GoodPeer, HttpMethod.Get, $"/v1/s2s/users/{aliceName}", "good.test", "local.test");
        badReq.Headers.Remove(S2SHeaders.Signature);
        // negative-sig-test: tampered S2S header signature must be rejected 401
        badReq.Headers.TryAddWithoutValidation(S2SHeaders.Signature, Convert.ToBase64String(new byte[64]));
        Assert.Equal(HttpStatusCode.Unauthorized, (await c.SendAsync(badReq)).StatusCode);
    }

    [Fact]
    public async Task Sec72_RoguePeer_CannotReanchorExistingGroupOrInjectMembers_DirectS2S()
    {
        var env = CreateEnv(); await using var _ = env.Factory; using var c = env.Factory.CreateClient();
        var admin = await c.RegisterAsync(TestData.CreateRegisterRequest($"a_{Guid.NewGuid():N}"[..16]));
        var member = await c.RegisterAsync(TestData.CreateRegisterRequest($"m_{Guid.NewGuid():N}"[..16]));
        var groupId = await SeedLocalGroupAsync(env.Factory, admin, member, "good.test");
        var intruder = await c.RegisterAsync(TestData.CreateRegisterRequest($"i_{Guid.NewGuid():N}"[..16]));
        var body = MakeGenesisBody(groupId, intruder.UserId, intruder.DeviceId, "evil.test", member.UserId, "local.test");
        var reqJson = JsonSerializer.Serialize(new S2SGroupSyncRequest(groupId, "evil.test", null,
            [new FederatedGroupMemberRouteDto(intruder.UserId, "local.test", "admin", true)],
            [new FederatedGroupOpDto(1, Convert.ToBase64String(body), TestEd25519Signer.SignWithLabel("sec72", body) is var sig ? Convert.ToBase64String(sig) : "", intruder.UserId, intruder.DeviceId, DateTimeOffset.UtcNow)]), JsonOpts);
        using var req = SignedS2S(env.EvilPeer, HttpMethod.Post, $"/v1/s2s/groups/{groupId}/sync", "evil.test", "local.test", reqJson);
        var resp = await c.SendAsync(req);
        Assert.Equal(HttpStatusCode.Forbidden, resp.StatusCode);
    }

    [Fact]
    public async Task Sec72_RoguePeer_CannotReanchorExistingGroupOrInjectMembers_RelayedInner()
    {
        var env = CreateEnv(); await using var _ = env.Factory; using var c = env.Factory.CreateClient();
        var admin = await c.RegisterAsync(TestData.CreateRegisterRequest($"a_{Guid.NewGuid():N}"[..16]));
        var member = await c.RegisterAsync(TestData.CreateRegisterRequest($"m_{Guid.NewGuid():N}"[..16]));
        var groupId = await SeedLocalGroupAsync(env.Factory, admin, member, "good.test");
        var intruder = await c.RegisterAsync(TestData.CreateRegisterRequest($"i_{Guid.NewGuid():N}"[..16]));
        var body = MakeGenesisBody(groupId, intruder.UserId, intruder.DeviceId, "evil.test", member.UserId, "local.test");
        var innerJson = JsonSerializer.Serialize(new S2SGroupSyncRequest(groupId, "evil.test", null,
            [new FederatedGroupMemberRouteDto(intruder.UserId, "local.test", "admin", true)],
            [new FederatedGroupOpDto(1, Convert.ToBase64String(body), Convert.ToBase64String(TestEd25519Signer.SignWithLabel("sec72r", body)), intruder.UserId, intruder.DeviceId, DateTimeOffset.UtcNow)]), JsonOpts);
        using var req = SignedRelay(env, env.EvilPeer, "evil.test", $"/v1/s2s/groups/{groupId}/sync", innerJson);
        var resp = await c.SendAsync(req);
        Assert.True(resp.StatusCode is HttpStatusCode.Forbidden or HttpStatusCode.BadRequest, $"SEC-72 relayed sync accepted: {resp.StatusCode}");
    }

    [Fact]
    public async Task Sec73_RoguePeer_ForgedGroupMembershipSignatureRejected_DirectS2S()
    {
        var env = CreateEnv(); await using var _ = env.Factory; using var c = env.Factory.CreateClient();
        var member = await c.RegisterAsync(TestData.CreateRegisterRequest($"m_{Guid.NewGuid():N}"[..16]));
        var groupId = Guid.NewGuid(); var evilUser = Guid.NewGuid(); var evilDev = Guid.NewGuid();
        var body = MakeGenesisBody(groupId, evilUser, evilDev, "evil.test", member.UserId, "local.test");
        // negative-sig-test: forged membership op signature must be rejected by S2S sync
        var forgedSig = Convert.ToBase64String(new byte[64]);
        var reqJson = JsonSerializer.Serialize(new S2SGroupSyncRequest(groupId, "evil.test", null,
            [new FederatedGroupMemberRouteDto(member.UserId, "local.test", "member", true)],
            [new FederatedGroupOpDto(1, Convert.ToBase64String(body), forgedSig, evilUser, evilDev, DateTimeOffset.UtcNow)]), JsonOpts);
        using var req = SignedS2S(env.EvilPeer, HttpMethod.Post, $"/v1/s2s/groups/{groupId}/sync", "evil.test", "local.test", reqJson);
        var resp = await c.SendAsync(req);
        Assert.True(resp.StatusCode is HttpStatusCode.BadRequest or HttpStatusCode.Forbidden, $"SEC-73 S2S accepted forged sig: {resp.StatusCode}");
    }

    [Fact]
    public async Task Sec73_RoguePeer_ForgedGroupMembershipSignatureRejected_FederationProxy()
    {
        var env = CreateEnv(); await using var _ = env.Factory; using var c = env.Factory.CreateClient();
        var alice = await c.RegisterAsync(TestData.CreateRegisterRequest($"a_{Guid.NewGuid():N}"[..16]));
        var groupId = Guid.NewGuid();
        var body = MakeGenesisBody(groupId, alice.UserId, alice.DeviceId, "local.test", Guid.NewGuid(), "good.test");
        // negative-sig-test: forged membership op signature must be rejected by FederationProxy sync
        var forgedSig = Convert.ToBase64String(new byte[64]);
        using var auth = env.Factory.CreateClient(); auth.SetBearer(alice.AccessToken);
        var resp = await auth.PostAsJsonAsync("/v1/federation/groups", new FederatedGroupSyncRequest(groupId, null,
            [new FederatedGroupMemberRouteDto(alice.UserId, "local.test", "admin", true)],
            [new FederatedGroupOpDto(1, Convert.ToBase64String(body), forgedSig, alice.UserId, alice.DeviceId, DateTimeOffset.UtcNow)]));
        Assert.True(resp.StatusCode is HttpStatusCode.BadRequest or HttpStatusCode.Forbidden, $"SEC-73 proxy accepted forged sig: {resp.StatusCode}");
    }

    [Fact]
    public async Task Sec73_RoguePeer_ForgedGroupMembershipSignatureRejected_RelayedInner()
    {
        var env = CreateEnv(); await using var _ = env.Factory; using var c = env.Factory.CreateClient();
        var member = await c.RegisterAsync(TestData.CreateRegisterRequest($"m_{Guid.NewGuid():N}"[..16]));
        var groupId = Guid.NewGuid(); var evilUser = Guid.NewGuid(); var evilDev = Guid.NewGuid();
        var body = MakeGenesisBody(groupId, evilUser, evilDev, "evil.test", member.UserId, "local.test");
        // negative-sig-test: forged membership op signature must be rejected via relayed inner sync
        var forgedSig = Convert.ToBase64String(new byte[64]);
        var innerJson = JsonSerializer.Serialize(new S2SGroupSyncRequest(groupId, "evil.test", null,
            [new FederatedGroupMemberRouteDto(member.UserId, "local.test", "member", true)],
            [new FederatedGroupOpDto(1, Convert.ToBase64String(body), forgedSig, evilUser, evilDev, DateTimeOffset.UtcNow)]), JsonOpts);
        using var req = SignedRelay(env, env.EvilPeer, "evil.test", $"/v1/s2s/groups/{groupId}/sync", innerJson);
        var resp = await c.SendAsync(req);
        Assert.True(resp.StatusCode is HttpStatusCode.BadRequest or HttpStatusCode.Forbidden, $"SEC-73 relayed accepted forged sig: {resp.StatusCode}");
    }

    [Fact]
    public async Task Sec74_FederationProxy_SendGroupMessagesRejectsUnroutedTargetDomain()
    {
        var env = CreateEnv(); await using var _ = env.Factory; using var c = env.Factory.CreateClient();
        var admin = await c.RegisterAsync(TestData.CreateRegisterRequest($"a_{Guid.NewGuid():N}"[..16]));
        var member = await c.RegisterAsync(TestData.CreateRegisterRequest($"m_{Guid.NewGuid():N}"[..16]));
        var groupId = await SeedLocalGroupAsync(env.Factory, admin, member, "local.test");
        using var auth = env.Factory.CreateClient(); auth.SetBearer(member.AccessToken);
        // evil.test has NO FederatedGroupRoute for groupId!
        var resp = await auth.PostAsJsonAsync($"/v1/federation/groups/{groupId}/messages", new FederatedGroupSendRequest(
            [new FederatedGroupMessageEnvelopeDto("evil.test", Guid.NewGuid(), Guid.NewGuid(), 2, Convert.ToBase64String(new byte[32]))]));
        Assert.Equal(HttpStatusCode.Forbidden, resp.StatusCode);
    }

    [Fact]
    public async Task Sec75_RoguePeer_GroupMessagesEnforcesAccessKeyAndRecipientMembership_DirectS2S()
    {
        var env = CreateEnv(); await using var _ = env.Factory; using var c = env.Factory.CreateClient();
        var admin = await c.RegisterAsync(TestData.CreateRegisterRequest($"a_{Guid.NewGuid():N}"[..16]));
        var member = await c.RegisterAsync(TestData.CreateRegisterRequest($"m_{Guid.NewGuid():N}"[..16]));
        var outsider = await c.RegisterAsync(TestData.CreateRegisterRequest($"o_{Guid.NewGuid():N}"[..16]));
        var keyHash = SHA256.HashData(RandomNumberGenerator.GetBytes(32));
        var groupId = await SeedLocalGroupAsync(env.Factory, admin, member, "local.test", keyHash);
        var reqJson = JsonSerializer.Serialize(new S2SGroupMessagesRequest("good.test",
            [new S2SGroupMessageItemDto(Guid.NewGuid().ToString("N"), outsider.UserId, outsider.DeviceId, 2, Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)), Sealed: true, DeliveryAccessKeyBase64: null)]), JsonOpts);
        using var req = SignedS2S(env.GoodPeer, HttpMethod.Post, $"/v1/s2s/groups/{groupId}/messages", "good.test", "local.test", reqJson);
        var resp = await c.SendAsync(req);
        var body = await resp.Content.ReadAsStringAsync();
        Assert.True(resp.StatusCode == HttpStatusCode.Forbidden || body.Contains("error\":\"", StringComparison.Ordinal) && !body.Contains("error\":null", StringComparison.Ordinal), $"SEC-75 accepted sealed non-member delivery without access key: {resp.StatusCode} {body}");
    }

    [Fact]
    public async Task Sec75_RoguePeer_GroupMessagesEnforcesAccessKeyAndRecipientMembership_RelayedInner()
    {
        var env = CreateEnv(); await using var _ = env.Factory; using var c = env.Factory.CreateClient();
        var admin = await c.RegisterAsync(TestData.CreateRegisterRequest($"a_{Guid.NewGuid():N}"[..16]));
        var member = await c.RegisterAsync(TestData.CreateRegisterRequest($"m_{Guid.NewGuid():N}"[..16]));
        var outsider = await c.RegisterAsync(TestData.CreateRegisterRequest($"o_{Guid.NewGuid():N}"[..16]));
        var keyHash = SHA256.HashData(RandomNumberGenerator.GetBytes(32));
        var groupId = await SeedLocalGroupAsync(env.Factory, admin, member, "local.test", keyHash);
        var innerJson = JsonSerializer.Serialize(new S2SGroupMessagesRequest("good.test",
            [new S2SGroupMessageItemDto(Guid.NewGuid().ToString("N"), outsider.UserId, outsider.DeviceId, 2, Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)), Sealed: true, DeliveryAccessKeyBase64: null)]), JsonOpts);
        using var req = SignedRelay(env, env.GoodPeer, "good.test", $"/v1/s2s/groups/{groupId}/messages", innerJson);
        var resp = await c.SendAsync(req);
        using var scope = env.Factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var delivered = await db.MessageEnvelopes.CountAsync(e => e.RecipientDeviceId == outsider.DeviceId);
        Assert.Equal(0, delivered);
    }

    [Fact]
    public async Task Sec76_NonAdminMember_CannotUpdateGroupDeliveryAccess()
    {
        var env = CreateEnv(); await using var _ = env.Factory; using var c = env.Factory.CreateClient();
        var admin = await c.RegisterAsync(TestData.CreateRegisterRequest($"a_{Guid.NewGuid():N}"[..16]));
        var member = await c.RegisterAsync(TestData.CreateRegisterRequest($"m_{Guid.NewGuid():N}"[..16]));
        var groupId = await SeedLocalGroupAsync(env.Factory, admin, member, "local.test");
        using var auth = env.Factory.CreateClient(); auth.SetBearer(member.AccessToken);
        var resp = await auth.PutAsJsonAsync($"/v1/groups/{groupId}/delivery-access", new UpdateGroupDeliveryAccessRequest(Convert.ToBase64String(SHA256.HashData(RandomNumberGenerator.GetBytes(32)))));
        Assert.Equal(HttpStatusCode.Forbidden, resp.StatusCode);
    }

    [Fact]
    public async Task Sec77_FederationProxy_GetGroupOpsIgnoresMismatchedHomeServerDomain()
    {
        var env = CreateEnv(); await using var _ = env.Factory; using var c = env.Factory.CreateClient();
        var admin = await c.RegisterAsync(TestData.CreateRegisterRequest($"a_{Guid.NewGuid():N}"[..16]));
        var member = await c.RegisterAsync(TestData.CreateRegisterRequest($"m_{Guid.NewGuid():N}"[..16]));
        var groupId = await SeedLocalGroupAsync(env.Factory, admin, member, "good.test");
        using var auth = env.Factory.CreateClient(); auth.SetBearer(member.AccessToken);
        var resp = await auth.GetAsync($"/v1/federation/groups/{groupId}/ops?homeServerDomain=evil.test");
        Assert.DoesNotContain(env.Stub.Calls, call => call.Peer == "evil.test" && call.Path.Contains("/ops", StringComparison.Ordinal));
        Assert.True(resp.StatusCode is HttpStatusCode.Forbidden or HttpStatusCode.OK);
    }

    [Fact]
    public async Task Sec78_RoguePeer_OversizedSyncBatchRejected400()
    {
        var env = CreateEnv(); await using var _ = env.Factory; using var c = env.Factory.CreateClient();
        var groupId = Guid.NewGuid();
        var hugeMembers = Enumerable.Range(0, 300).Select(_ => new FederatedGroupMemberRouteDto(Guid.NewGuid(), "evil.test", "member", true)).ToList();
        var reqJson = JsonSerializer.Serialize(new S2SGroupSyncRequest(groupId, "evil.test", null, hugeMembers, []), JsonOpts);
        using var req = SignedS2S(env.EvilPeer, HttpMethod.Post, $"/v1/s2s/groups/{groupId}/sync", "evil.test", "local.test", reqJson);
        var resp = await c.SendAsync(req);
        Assert.Equal(HttpStatusCode.BadRequest, resp.StatusCode);
    }

    [Fact]
    public async Task Sec73_RoguePeer_CannotEnumerateDeviceListsByUserId()
    {
        var env = CreateEnv(); await using var _ = env.Factory; using var c = env.Factory.CreateClient();
        var admin = await c.RegisterAsync(TestData.CreateRegisterRequest($"a_{Guid.NewGuid():N}"[..16]));
        var victim = await c.RegisterAsync(TestData.CreateRegisterRequest($"v_{Guid.NewGuid():N}"[..16]));
        var deleted = await c.RegisterAsync(TestData.CreateRegisterRequest($"d_{Guid.NewGuid():N}"[..16]));
        await SeedLocalGroupAsync(env.Factory, admin, victim, "good.test");

        await using (var scope = env.Factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var delUser = await db.Users.FirstAsync(u => u.Id == deleted.UserId);
            delUser.IsDeleted = true;
            await db.SaveChangesAsync();
        }

        // good.test shares an active group with victim -> 200 OK
        using var goodReq = SignedS2S(env.GoodPeer, HttpMethod.Get, $"/v1/s2s/users/by-id/{victim.UserId}/device-lists", "good.test", "local.test");
        var goodResp = await c.SendAsync(goodReq);
        Assert.Equal(HttpStatusCode.OK, goodResp.StatusCode);

        // evil.test does NOT share a group with victim -> indistinguishable 404 from unknown & deleted users
        using var evilVictimReq = SignedS2S(env.EvilPeer, HttpMethod.Get, $"/v1/s2s/users/by-id/{victim.UserId}/device-lists", "evil.test", "local.test");
        var evilVictimResp = await c.SendAsync(evilVictimReq);
        var evilVictimBody = await evilVictimResp.Content.ReadAsStringAsync();

        var missingId = Guid.NewGuid();
        using var evilMissingReq = SignedS2S(env.EvilPeer, HttpMethod.Get, $"/v1/s2s/users/by-id/{missingId}/device-lists", "evil.test", "local.test");
        var evilMissingResp = await c.SendAsync(evilMissingReq);
        var evilMissingBody = await evilMissingResp.Content.ReadAsStringAsync();

        using var evilDeletedReq = SignedS2S(env.EvilPeer, HttpMethod.Get, $"/v1/s2s/users/by-id/{deleted.UserId}/device-lists", "evil.test", "local.test");
        var evilDeletedResp = await c.SendAsync(evilDeletedReq);
        var evilDeletedBody = await evilDeletedResp.Content.ReadAsStringAsync();

        Assert.Equal(HttpStatusCode.NotFound, evilVictimResp.StatusCode);
        Assert.Equal(evilMissingResp.StatusCode, evilVictimResp.StatusCode);
        Assert.Equal(evilDeletedResp.StatusCode, evilVictimResp.StatusCode);
        Assert.Equal(evilMissingBody, evilVictimBody);
        Assert.Equal(evilDeletedBody, evilVictimBody);

        // Relayed envelopes reject device-lists targetPath outright in RelayEnvelopeCrypto.Seal
        Assert.Throws<ArgumentException>(() =>
            SignedRelay(env, env.EvilPeer, "evil.test", $"/v1/s2s/users/by-id/{victim.UserId}/device-lists", "{}"));
    }

    // Guard #2a (SEC-97): ops:[] MUST NOT add, reactivate, deactivate, or promote remote FederatedGroupRoutes on existing groups.
    [Fact]
    public async Task Sec97_Guard_EmptyOpsCannotMutateRemoteGroupRoutes_FederationProxy()
    {
        var env = CreateEnv(); await using var _ = env.Factory; using var c = env.Factory.CreateClient();
        var admin = await c.RegisterAsync(TestData.CreateRegisterRequest($"a_{Guid.NewGuid():N}"[..16]));
        var member = await c.RegisterAsync(TestData.CreateRegisterRequest($"m_{Guid.NewGuid():N}"[..16]));
        var groupId = await SeedLocalGroupAsync(env.Factory, admin, member, "local.test");
        var leftRemoteId = Guid.NewGuid();
        var activeRemoteId = Guid.Empty;
        await using (var scope = env.Factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            activeRemoteId = (await db.FederatedGroupRoutes.AsNoTracking().FirstAsync(r => r.GroupId == groupId)).RemoteUserId;
            db.FederatedGroupRoutes.Add(new FederatedGroupRoute
            {
                Id = Guid.NewGuid(),
                GroupId = groupId,
                HomeServerDomain = "local.test",
                RemoteUserId = leftRemoteId,
                RemoteServerDomain = "good.test",
                Role = "member",
                JoinedAt = DateTimeOffset.UtcNow.AddMinutes(-5),
                LeftAt = DateTimeOffset.UtcNow.AddMinutes(-1),
            });
            await db.SaveChangesAsync();
        }

        using var auth = TestFlows.ClientFor(env.Factory, admin);

        // 1. Add new remote member with ops:[] -> 403 MEMBERSHIP_OP_REQUIRED
        var intruderId = Guid.NewGuid();
        var addRes = await auth.PostAsJsonAsync("/v1/federation/groups", new FederatedGroupSyncRequest(groupId, null,
            [
                new FederatedGroupMemberRouteDto(admin.UserId, "local.test", "admin", true),
                new FederatedGroupMemberRouteDto(member.UserId, "local.test", "member", true),
                new FederatedGroupMemberRouteDto(activeRemoteId, "good.test", "member", true),
                new FederatedGroupMemberRouteDto(intruderId, "evil.test", "member", true),
            ], []));
        Assert.Equal(HttpStatusCode.Forbidden, addRes.StatusCode);
        Assert.Contains("MEMBERSHIP_OP_REQUIRED", await addRes.Content.ReadAsStringAsync(), StringComparison.Ordinal);

        // 2. Reactivate left remote member with ops:[] -> 403 MEMBERSHIP_OP_REQUIRED
        var reactRes = await auth.PostAsJsonAsync("/v1/federation/groups", new FederatedGroupSyncRequest(groupId, null,
            [
                new FederatedGroupMemberRouteDto(admin.UserId, "local.test", "admin", true),
                new FederatedGroupMemberRouteDto(member.UserId, "local.test", "member", true),
                new FederatedGroupMemberRouteDto(activeRemoteId, "good.test", "member", true),
                new FederatedGroupMemberRouteDto(leftRemoteId, "good.test", "member", true),
            ], []));
        Assert.Equal(HttpStatusCode.Forbidden, reactRes.StatusCode);
        Assert.Contains("MEMBERSHIP_OP_REQUIRED", await reactRes.Content.ReadAsStringAsync(), StringComparison.Ordinal);

        // 3. Promote existing remote member to admin with ops:[] -> 403 MEMBERSHIP_OP_REQUIRED
        var promoRes = await auth.PostAsJsonAsync("/v1/federation/groups", new FederatedGroupSyncRequest(groupId, null,
            [
                new FederatedGroupMemberRouteDto(admin.UserId, "local.test", "admin", true),
                new FederatedGroupMemberRouteDto(member.UserId, "local.test", "member", true),
                new FederatedGroupMemberRouteDto(activeRemoteId, "good.test", "admin", true),
            ], []));
        Assert.Equal(HttpStatusCode.Forbidden, promoRes.StatusCode);
        Assert.Contains("MEMBERSHIP_OP_REQUIRED", await promoRes.Content.ReadAsStringAsync(), StringComparison.Ordinal);

        // Verify zero FederatedGroupRoutes rows were mutated
        await using (var scope = env.Factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var routes = await db.FederatedGroupRoutes.AsNoTracking().Where(r => r.GroupId == groupId).ToListAsync();
            Assert.Equal(2, routes.Count);
            Assert.DoesNotContain(routes, r => r.RemoteUserId == intruderId);
            var activeRow = Assert.Single(routes, r => r.RemoteUserId == activeRemoteId);
            Assert.Equal("member", activeRow.Role);
            Assert.Null(activeRow.LeftAt);
            var leftRow = Assert.Single(routes, r => r.RemoteUserId == leftRemoteId);
            Assert.NotNull(leftRow.LeftAt);
        }
    }

    // Guard #2b (SEC-98): tampered relay packet carrying a fresh RelayId must NOT burn that RelayId;
    // the authentic packet with the same RelayId must still succeed, and replaying the authentic one must 409.
    [Fact]
    public async Task Sec98_Guard_TamperedRelayEnvelopeDoesNotBurnRelayId()
    {
        var env = CreateEnv(); await using var _ = env.Factory; using var c = env.Factory.CreateClient();
        var victim = await c.RegisterAsync(TestData.CreateRegisterRequest($"v_{Guid.NewGuid():N}"[..16]));
        var idempKey = $"sec98-{Guid.NewGuid():N}";
        var innerJson = JsonSerializer.Serialize(new S2SDeliverMessageRequest(
            idempKey, "good.test", victim.UserId, victim.DeviceId, 3, Convert.ToBase64String(new byte[32])), JsonOpts);

        var validOuter = RelayEnvelopeCrypto.Seal(
            env.GoodPeer, "good.test", "local.test", env.ServerRelayPubB64,
            "/v1/s2s/messages", innerJson, 3, TimeSpan.FromMinutes(2));

        // 1. Tamper the ciphertext while keeping the EXACT same RelayId
        var rawCt = Convert.FromBase64String(validOuter.CiphertextBase64);
        rawCt[0] ^= 0xFF;
        var tamperedOuter = validOuter with { CiphertextBase64 = Convert.ToBase64String(rawCt) };
        using var tamperedReq = SignedS2S(env.EvilPeer, HttpMethod.Post, "/v1/s2s/relay", "evil.test", "local.test",
            JsonSerializer.Serialize(tamperedOuter, JsonOpts));
        var tamperedResp = await c.SendAsync(tamperedReq);
        Assert.True((int)tamperedResp.StatusCode >= 400 && (int)tamperedResp.StatusCode < 500,
            $"Tampered relay envelope unexpectedly accepted: {tamperedResp.StatusCode}");

        // Confirm RelayId was NOT burned in relay_seen_entries
        await using (var scope = env.Factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            Assert.False(await db.RelaySeenEntries.AsNoTracking().AnyAsync(r => r.RelayId == validOuter.RelayId));
        }

        // 2. Authentic signed relay packet with the EXACT same RelayId MUST still succeed
        using var validReq = SignedS2S(env.GoodPeer, HttpMethod.Post, "/v1/s2s/relay", "good.test", "local.test",
            JsonSerializer.Serialize(validOuter, JsonOpts));
        var validResp = await c.SendAsync(validReq);
        Assert.Equal(HttpStatusCode.OK, validResp.StatusCode);

        // 3. Replay of the accepted authentic packet MUST still return 409 RELAY_REPLAY_DETECTED
        using var replayReq = SignedS2S(env.GoodPeer, HttpMethod.Post, "/v1/s2s/relay", "good.test", "local.test",
            JsonSerializer.Serialize(validOuter, JsonOpts));
        var replayResp = await c.SendAsync(replayReq);
        Assert.Equal(HttpStatusCode.Conflict, replayResp.StatusCode);
        Assert.Contains("RELAY_REPLAY_DETECTED", await replayResp.Content.ReadAsStringAsync(), StringComparison.Ordinal);
    }

    // SEC-101a: malformed group relay TargetPath with extra path segment must be rejected by both
    // RelayEnvelopeCrypto.IsAllowedTargetPath and the server relay endpoint without burning RelayId.
    [Fact]
    public async Task Sec101_ExtraSegmentGroupRelayPathRejected_WithoutBurningRelayId()
    {
        var env = CreateEnv(); await using var _ = env.Factory; using var c = env.Factory.CreateClient();
        var groupId = Guid.NewGuid();
        var badPath = $"/v1/s2s/groups/{groupId:D}/extra/messages";
        Assert.False(RelayEnvelopeCrypto.IsAllowedTargetPath(badPath));

        // Bypass client-side Seal check (simulating a rogue peer) to verify server defense-in-depth.
        var id = Guid.NewGuid();
        var issued = DateTimeOffset.UtcNow;
        var expires = issued.AddMinutes(2);
        var sig = env.GoodPeer.Sign(RelayEnvelopeCrypto.BuildOriginCanonicalBytes(
            id, "good.test", "local.test", badPath, "{}", issued, expires));
        var inner = new RelayInnerEnvelope("good.test", badPath, "{}", issued, Convert.ToBase64String(sig));
        var padded = RelayEnvelopeCrypto.PadFrame(JsonSerializer.SerializeToUtf8Bytes(inner, JsonOpts));
        using var eph = NSec.Cryptography.Key.Create(NSec.Cryptography.KeyAgreementAlgorithm.X25519);
        var ephPub = eph.PublicKey.Export(NSec.Cryptography.KeyBlobFormat.RawPublicKey);
        var destPub = NSec.Cryptography.PublicKey.Import(NSec.Cryptography.KeyAgreementAlgorithm.X25519,
            Convert.FromBase64String(env.ServerRelayPubB64), NSec.Cryptography.KeyBlobFormat.RawPublicKey);
        using var shared = NSec.Cryptography.KeyAgreementAlgorithm.X25519.Agree(eph, destPub)!;
        var aesKey = NSec.Cryptography.KeyDerivationAlgorithm.HkdfSha256.DeriveBytes(
            shared, ephPub, System.Text.Encoding.UTF8.GetBytes("gdot-s2s-relay-aead-v1"), 32);
        var nonce = new byte[12];
        var ct = new byte[padded.Length + 16];
        using (var gcm = new System.Security.Cryptography.AesGcm(aesKey, 16))
            gcm.Encrypt(nonce, padded, ct.AsSpan(0, padded.Length), ct.AsSpan(padded.Length, 16),
                RelayEnvelopeCrypto.BuildAad(id, "local.test", expires));
        var outer = new RelayOuterEnvelope(id, "local.test", 0, 3, [], expires,
            Convert.ToBase64String(ephPub), Convert.ToBase64String(nonce), Convert.ToBase64String(ct));

        using var req = SignedS2S(env.GoodPeer, HttpMethod.Post, "/v1/s2s/relay", "good.test", "local.test",
            JsonSerializer.Serialize(outer, JsonOpts));
        var resp = await c.SendAsync(req);
        Assert.True(resp.StatusCode == HttpStatusCode.Forbidden || resp.StatusCode == HttpStatusCode.BadRequest,
            $"Expected 403/400 for extra-segment group relay path, got {resp.StatusCode}");

        await using var scope = env.Factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        Assert.False(await db.RelaySeenEntries.AsNoTracking().AnyAsync(r => r.RelayId == id));
    }

    // SEC-101b: failed inner dispatch rolls back RelaySeenEntry so RelayId is NOT burned.
    [Fact]
    public async Task Sec101_FailedInnerDispatchRollsBackRelaySeenEntry()
    {
        var env = CreateEnv(); await using var _ = env.Factory; using var c = env.Factory.CreateClient();
        var unknownRecipientId = Guid.NewGuid();
        var unknownDeviceId = Guid.NewGuid();
        var innerJson = JsonSerializer.Serialize(new S2SDeliverMessageRequest(
            $"sec101-fail-{Guid.NewGuid():N}", "good.test", unknownRecipientId, unknownDeviceId, 3, Convert.ToBase64String(new byte[32])), JsonOpts);
        var outer = RelayEnvelopeCrypto.Seal(
            env.GoodPeer, "good.test", "local.test", env.ServerRelayPubB64,
            "/v1/s2s/messages", innerJson, 3, TimeSpan.FromMinutes(2));

        using var req = SignedS2S(env.GoodPeer, HttpMethod.Post, "/v1/s2s/relay", "good.test", "local.test",
            JsonSerializer.Serialize(outer, JsonOpts));
        var resp = await c.SendAsync(req);
        Assert.True((int)resp.StatusCode >= 400 && (int)resp.StatusCode < 500,
            $"Expected 4xx for unknown recipient, got {resp.StatusCode}");

        await using var scope = env.Factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        Assert.False(await db.RelaySeenEntries.AsNoTracking().AnyAsync(r => r.RelayId == outer.RelayId));
    }

    // SEC-101c: concurrent authentic duplicate relay packets must result in exactly one 200 OK and one 409 RELAY_REPLAY_DETECTED.
    [Fact]
    public async Task Sec101_ConcurrentAuthenticRelayDuplicates_DeliverExactlyOnce()
    {
        var env = CreateEnv(); await using var _ = env.Factory; using var c1 = env.Factory.CreateClient(); using var c2 = env.Factory.CreateClient();
        var victim = await c1.RegisterAsync(TestData.CreateRegisterRequest($"s101_{Guid.NewGuid():N}"[..16]));
        var idempKey = $"sec101-dup-{Guid.NewGuid():N}";
        var innerJson = JsonSerializer.Serialize(new S2SDeliverMessageRequest(
            idempKey, "good.test", victim.UserId, victim.DeviceId, 3, Convert.ToBase64String(new byte[32])), JsonOpts);
        var outer = RelayEnvelopeCrypto.Seal(
            env.GoodPeer, "good.test", "local.test", env.ServerRelayPubB64,
            "/v1/s2s/messages", innerJson, 3, TimeSpan.FromMinutes(2));
        var body = JsonSerializer.Serialize(outer, JsonOpts);

        using var req1 = SignedS2S(env.GoodPeer, HttpMethod.Post, "/v1/s2s/relay", "good.test", "local.test", body);
        using var req2 = SignedS2S(env.GoodPeer, HttpMethod.Post, "/v1/s2s/relay", "good.test", "local.test", body);
        var results = await Task.WhenAll(c1.SendAsync(req1), c2.SendAsync(req2));
        var codes = results.Select(r => r.StatusCode).OrderBy(x => x).ToList();
        Assert.Equal([HttpStatusCode.OK, HttpStatusCode.Conflict], codes);
        var conflict = results.Single(r => r.StatusCode == HttpStatusCode.Conflict);
        Assert.Contains("RELAY_REPLAY_DETECTED", await conflict.Content.ReadAsStringAsync(), StringComparison.Ordinal);

        await using var scope = env.Factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        Assert.Equal(1, await db.RelaySeenEntries.AsNoTracking().CountAsync(r => r.RelayId == outer.RelayId));
        Assert.Equal(1, await db.MessageEnvelopes.AsNoTracking().CountAsync(e => e.RecipientDeviceId == victim.DeviceId && e.IdempotencyKey != null && e.IdempotencyKey.Contains(idempKey)));
    }

    private sealed class ObservingNotifyQueue(IServiceProvider rootServices) : IEnvelopeNotifyQueue
    {
        public ConcurrentQueue<(EnvelopeNotifyItem Item, bool VisibleOutsideTx)> Events { get; } = new();
        public int QueuedCount => Events.Count;
        public int Capacity => 1024;
        public bool TryEnqueue(EnvelopeNotifyItem item)
        {
            using var scope = rootServices.CreateScope();
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var visible = db.MessageEnvelopes.AsNoTracking().Any(e => e.Id == item.EnvelopeId);
            Events.Enqueue((item, visible));
            return true;
        }
        public bool TryEnqueueMany(IReadOnlyList<EnvelopeNotifyItem> items)
        {
            foreach (var item in items) TryEnqueue(item);
            return true;
        }
    }

    private sealed class FailingRelaySeenInterceptor : Microsoft.EntityFrameworkCore.Diagnostics.SaveChangesInterceptor
    {
        public override ValueTask<Microsoft.EntityFrameworkCore.Diagnostics.InterceptionResult<int>> SavingChangesAsync(
            Microsoft.EntityFrameworkCore.Diagnostics.DbContextEventData eventData,
            Microsoft.EntityFrameworkCore.Diagnostics.InterceptionResult<int> result,
            CancellationToken cancellationToken = default)
        {
            if (eventData.Context is not null &&
                eventData.Context.ChangeTracker.Entries<RelaySeenEntry>().Any(e => e.State == EntityState.Added))
            {
                throw new DbUpdateException("simulated-non-unique-db-failure", new InvalidOperationException("connection reset"));
            }
            return base.SavingChangesAsync(eventData, result, cancellationToken);
        }
    }

    // SEC-106: Relayed delivery must defer SignalR wake-ups until AFTER destTx commits
    // and emit zero notifications when the relay transaction rolls back.
    [Fact]
    public async Task Sec106_RelayDefersNotificationsUntilAfterCommitAndSuppressesOnRollback()
    {
        ObservingNotifyQueue? observer = null;
        var baseEnv = CreateEnv();
        await using var factory = baseEnv.Factory.WithWebHostBuilder(b =>
        {
            b.ConfigureServices(services =>
            {
                services.RemoveAll<IEnvelopeNotifyQueue>();
                services.AddSingleton<IEnvelopeNotifyQueue>(sp =>
                {
                    observer = new ObservingNotifyQueue(sp);
                    return observer;
                });
            });
        });
        using var c = factory.CreateClient();
        var victim = await c.RegisterAsync(TestData.CreateRegisterRequest($"s106_{Guid.NewGuid():N}"[..16]));

        var failInner = JsonSerializer.Serialize(new S2SDeliverMessageRequest(
            $"sec106-rb-{Guid.NewGuid():N}", "good.test", Guid.NewGuid(), Guid.NewGuid(), 3, Convert.ToBase64String(new byte[32])), JsonOpts);
        using var failReq = SignedRelay(baseEnv, baseEnv.GoodPeer, "good.test", "/v1/s2s/messages", failInner);
        var failResp = await c.SendAsync(failReq);
        Assert.True((int)failResp.StatusCode >= 400 && (int)failResp.StatusCode < 500);
        Assert.NotNull(observer);
        Assert.Empty(observer!.Events);

        var okInner = JsonSerializer.Serialize(new S2SDeliverMessageRequest(
            $"sec106-ok-{Guid.NewGuid():N}", "good.test", victim.UserId, victim.DeviceId, 3, Convert.ToBase64String(new byte[32])), JsonOpts);
        using var okReq = SignedRelay(baseEnv, baseEnv.GoodPeer, "good.test", "/v1/s2s/messages", okInner);
        var okResp = await c.SendAsync(okReq);
        Assert.Equal(HttpStatusCode.OK, okResp.StatusCode);
        var recorded = Assert.Single(observer.Events);
        Assert.Equal(victim.DeviceId, recorded.Item.RecipientDeviceId);
        Assert.True(recorded.VisibleOutsideTx, "Notification fired before destTx committed!");
    }

    // SEC-107a: Malformed inner JSON must return 400 INVALID_INNER_PAYLOAD without burning RelayId.
    [Fact]
    public async Task Sec107_MalformedInnerJsonReturns400WithoutBurningRelayId()
    {
        var env = CreateEnv(); await using var _ = env.Factory; using var c = env.Factory.CreateClient();
        var groupId = Guid.NewGuid();
        var paths = new[]
        {
            "/v1/s2s/messages",
            $"/v1/s2s/groups/{groupId:D}/messages",
            $"/v1/s2s/groups/{groupId:D}/sync",
        };
        foreach (var targetPath in paths)
        {
            var outer = RelayEnvelopeCrypto.Seal(
                env.GoodPeer, "good.test", "local.test", env.ServerRelayPubB64,
                targetPath, "{not-valid-json", 3, TimeSpan.FromMinutes(2));
            using var req = SignedS2S(env.GoodPeer, HttpMethod.Post, "/v1/s2s/relay", "good.test", "local.test",
                JsonSerializer.Serialize(outer, JsonOpts));
            var resp = await c.SendAsync(req);
            Assert.Equal(HttpStatusCode.BadRequest, resp.StatusCode);
            Assert.Contains("INVALID_INNER_PAYLOAD", await resp.Content.ReadAsStringAsync(), StringComparison.Ordinal);

            await using var scope = env.Factory.Services.CreateAsyncScope();
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            Assert.False(await db.RelaySeenEntries.AsNoTracking().AnyAsync(r => r.RelayId == outer.RelayId));
        }
    }

    // SEC-107b: Non-unique DbUpdateException must NOT be misclassified as 409 RELAY_REPLAY_DETECTED.
    [Fact]
    public async Task Sec107_NonUniqueDbUpdateException_IsNotMisreportedAs409Replay()
    {
        Assert.False(PostgresUniqueViolation.IsUniqueViolation(
            new DbUpdateException("generic", new InvalidOperationException("transient"))));

        var baseEnv = CreateEnv();
        await using var factory = baseEnv.Factory.WithWebHostBuilder(b =>
        {
            b.ConfigureServices(services =>
            {
                services.AddSingleton<Microsoft.EntityFrameworkCore.Diagnostics.IInterceptor, FailingRelaySeenInterceptor>();
                var existing = services.Where(s =>
                    s.ServiceType == typeof(DbContextOptions<AppDbContext>) ||
                    s.ServiceType == typeof(DbContext) ||
                    s.ServiceType == typeof(AppDbContext) ||
                    (s.ServiceType.IsGenericType &&
                     s.ServiceType.GetGenericTypeDefinition().Name.StartsWith("IDbContextOptionsConfiguration", StringComparison.Ordinal) &&
                     s.ServiceType.GetGenericArguments()[0] == typeof(AppDbContext))).ToList();
                foreach (var d in existing) services.Remove(d);
                services.AddDbContext<AppDbContext>((sp, opts) =>
                {
                    var cs = sp.GetRequiredService<Microsoft.Extensions.Configuration.IConfiguration>()["ConnectionStrings:Default"];
                    opts.UseNpgsql(cs);
                    opts.AddInterceptors(sp.GetServices<Microsoft.EntityFrameworkCore.Diagnostics.IInterceptor>());
                });
                services.AddScoped<DbContext>(sp => sp.GetRequiredService<AppDbContext>());
            });
        });
        using var c = factory.CreateClient();
        var innerJson = JsonSerializer.Serialize(new S2SDeliverMessageRequest(
            $"sec107-db-{Guid.NewGuid():N}", "good.test", Guid.NewGuid(), Guid.NewGuid(), 3, Convert.ToBase64String(new byte[32])), JsonOpts);
        using var req = SignedRelay(baseEnv, baseEnv.GoodPeer, "good.test", "/v1/s2s/messages", innerJson);
        var resp = await c.SendAsync(req);
        Assert.NotEqual(HttpStatusCode.Conflict, resp.StatusCode);
        Assert.DoesNotContain("RELAY_REPLAY_DETECTED", await resp.Content.ReadAsStringAsync(), StringComparison.Ordinal);
        Assert.Equal(HttpStatusCode.InternalServerError, resp.StatusCode);
    }
}
