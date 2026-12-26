using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GdotChat.Application.DTOs;
using GdotChat.Domain.Exceptions;
using GdotChat.Application.Federation;
using GdotChat.Application.Identity;
using GdotChat.Application.Options;
using GdotChat.Application.Services;
using GdotChat.Infrastructure.Federation;
using GdotChat.Tests.Identity;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Xunit;

namespace GdotChat.Tests.Federation;

[Collection("Integration")]
public sealed class GroupMetadataGuardTests
{
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
    };

    private readonly GdotChatWebApplicationFactory _baseFactory;

    public GroupMetadataGuardTests(GdotChatWebApplicationFactory baseFactory)
    {
        _baseFactory = baseFactory;
    }

    [Theory]
    [InlineData("eyJuYW1lIjoiU2VjcmV0In0=")]
    [InlineData("   ")]
    [InlineData("AAAA")]
    public void Guard_RejectsAnyNonEmptyMetadata(string bad)
    {
        Assert.False(GroupMetadataGuard.IsEmpty(bad));
        Assert.Throws<InvalidMessageRequestException>(() => GroupMetadataGuard.EnsureEmpty(bad));
    }

    [Fact]
    public void Guard_AcceptsNullAndEmpty()
    {
        Assert.True(GroupMetadataGuard.IsEmpty(null));
        Assert.True(GroupMetadataGuard.IsEmpty(string.Empty));
        GroupMetadataGuard.EnsureEmpty(null);
        GroupMetadataGuard.EnsureEmpty(string.Empty);
    }

    private sealed class NoopFedClient : IFederationHttpClient
    {
        public Task<S2SHttpResult> SendSignedAsync(string targetPeerDomain, HttpMethod method, string pathAndQuery, string? jsonBody = null, string? idempotencyKey = null, CancellationToken ct = default)
            => Task.FromResult(new S2SHttpResult(true, 200, "{\"syncedRoutes\":1,\"syncedOps\":1}"));

        public Task<S2SBinaryResult> SendSignedBinaryAsync(string targetPeerDomain, HttpMethod method, string pathAndQuery, IReadOnlyDictionary<string, string>? extraHeaders = null, long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes, CancellationToken ct = default)
            => Task.FromResult(new S2SBinaryResult(false, 404, Array.Empty<byte>()));

        public Task<S2SStreamResult> SendSignedStreamAsync(string targetPeerDomain, HttpMethod method, string pathAndQuery, IReadOnlyDictionary<string, string>? extraHeaders = null, long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes, CancellationToken ct = default)
            => Task.FromResult(S2SStreamResult.Failure(404, "not_found"));
    }

    private sealed class GmStubResolver(Func<Guid, string, DeviceListResolutionResult> fn) : IRemoteDeviceListResolver
    {
        public Task<DeviceListResolutionResult> ResolveAsync(Guid userId, string serverDomain, CancellationToken ct = default) => Task.FromResult(fn(userId, serverDomain));
    }
    private readonly KitAccount _gmPeerAcct = new();
    private KitDevice _gmPeerPhone = null!;
    private IRemoteDeviceListResolver _gmResolver = new GmStubResolver((_, _) => DeviceListResolutionResult.Fail(404, "NOT_FOUND"));

    private WebApplicationFactory<Program> CreateFactory(string ownDomain, string peerDomain, string peerPub)
    {
        var ownSeed = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));
        return _baseFactory.WithWebHostBuilder(b =>
        {
            b.UseSetting("Federation:Enabled", "true");
            b.UseSetting("Federation:ServerDomain", ownDomain);
            b.UseSetting("Federation:SigningPrivateKeyBase64", ownSeed);
            b.UseSetting("Federation:AllowPrivateAddresses", "true");
            b.UseSetting("Federation:Peers:0:Domain", peerDomain);
            b.UseSetting("Federation:Peers:0:BaseUrl", "https://" + peerDomain);
            b.UseSetting("Federation:Peers:0:PublicKeyBase64", peerPub);
            b.UseSetting("Federation:Peers:0:Enabled", "true");
            b.ConfigureServices(s =>
            {
                s.RemoveAll<IFederationHttpClient>();
                s.AddSingleton<IFederationHttpClient>(new NoopFedClient());
                s.RemoveAll<IRemoteDeviceListResolver>();
                s.AddSingleton<IRemoteDeviceListResolver>(_gmResolver);
            });
        });
    }

    [Fact]
    public async Task Create_ProxySync_And_S2SSync_RejectNonNullEncryptedMetadata()
    {
        using var peerSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        var peerPub = Convert.ToBase64String(peerSigner.PublicKey);
        _gmPeerPhone = _gmPeerAcct.NewPhone();
        var gmPeerList = _gmPeerAcct.SignMik(_gmPeerAcct.Body(1, [_gmPeerAcct.Entry(_gmPeerPhone, _gmPeerAcct.MikCert(_gmPeerPhone), 1)]));
        _gmResolver = new GmStubResolver((uid, dom) => uid == _gmPeerAcct.AccountId && dom == "meta-b.test"
            ? DeviceListResolutionResult.Success([new ResolvedDeviceList(1, gmPeerList.List.IssuedAt, DeviceListHashing.ListHash(gmPeerList.Body), gmPeerList.Body, gmPeerList.List)])
            : DeviceListResolutionResult.Fail(404, "NOT_FOUND"));
        await using var factory = CreateFactory("meta-a.test", "meta-b.test", peerPub);
        using var client = factory.CreateClient();

        var reg = await client.RegisterAsync(TestData.CreateRegisterRequest($"u_{Guid.NewGuid():N}"[..16]));
        var groupId = Guid.NewGuid();
        var plainMeta = Convert.ToBase64String(Encoding.UTF8.GetBytes("{\"name\":\"Leaked\"}"));

        // 1. Create group with plaintext metadata → 400
        using var createReq = new HttpRequestMessage(HttpMethod.Post, "/v1/groups")
        {
            Content = JsonContent.Create(new CreateGroupRequest(
                MemberUserIds: Array.Empty<Guid>(),
                EncryptedMetadataBase64: plainMeta,
                SignedMembershipBase64: Convert.ToBase64String(new byte[16])), options: JsonOpts),
        };
        createReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", reg.AccessToken);
        var createResp = await client.SendAsync(createReq);
        Assert.Equal(HttpStatusCode.BadRequest, createResp.StatusCode);

        // 2. Proxy federated group sync with plaintext metadata → 400 GROUP_METADATA_FORBIDDEN
        using var proxyReq = new HttpRequestMessage(HttpMethod.Post, "/v1/federation/groups")
        {
            Content = JsonContent.Create(new FederatedGroupSyncRequest(
                GroupId: groupId,
                EncryptedMetadataBase64: plainMeta,
                Members: new[] { new FederatedGroupMemberRouteDto(reg.UserId, "meta-a.test", "admin", true) },
                Ops: Array.Empty<FederatedGroupOpDto>()), options: JsonOpts),
        };
        proxyReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", reg.AccessToken);
        var proxyResp = await client.SendAsync(proxyReq);
        Assert.Equal(HttpStatusCode.BadRequest, proxyResp.StatusCode);
        Assert.Contains(GroupMetadataGuard.ErrorCode, await proxyResp.Content.ReadAsStringAsync());

        // 3. S2S group sync with plaintext metadata -> 400 GROUP_METADATA_FORBIDDEN
        var path = $"/v1/s2s/groups/{groupId}/sync";
        var s2sBody = JsonSerializer.Serialize(new S2SGroupSyncRequest(
            GroupId: groupId,
            HomeServerDomain: "meta-b.test",
            EncryptedMetadataBase64: plainMeta,
            Members: new[] { new FederatedGroupMemberRouteDto(reg.UserId, "meta-a.test", "admin", true) },
            Ops: Array.Empty<FederatedGroupOpDto>()), JsonOpts);
        using (var s2sReq = SignS2S(peerSigner, HttpMethod.Post, path, "meta-b.test", "meta-a.test", s2sBody))
        {
            var s2sResp = await client.SendAsync(s2sReq);
            Assert.Equal(HttpStatusCode.BadRequest, s2sResp.StatusCode);
            Assert.Contains(GroupMetadataGuard.ErrorCode, await s2sResp.Content.ReadAsStringAsync());
        }

        // 4. Null metadata on S2S sync with valid signed v2 genesis op -> 200 OK
        var (regAcct, _) = HttpClientExtensions.KitFor(reg.DeviceId);
        var s2sGroupId = Guid.NewGuid();
        var s2sPath = $"/v1/s2s/groups/{s2sGroupId}/sync";
        var s2sGenBody = GroupMembershipCodec.Encode(new GroupMembershipCodec.Body(
            s2sGroupId, 1, new byte[32], GroupMembershipCodec.Op.Genesis,
            _gmPeerAcct.AccountId, _gmPeerPhone.Id, 1,
            [
                new GroupMembershipCodec.MemberPin(_gmPeerAcct.AccountId, GroupMembershipCodec.Role.Admin, _gmPeerAcct.MikPublic, "meta-b.test"),
                new GroupMembershipCodec.MemberPin(reg.UserId, GroupMembershipCodec.Role.Member, regAcct.MikPublic, "meta-a.test"),
            ], null, null, null));
        var s2sNullBody = JsonSerializer.Serialize(new S2SGroupSyncRequest(
            GroupId: s2sGroupId,
            HomeServerDomain: "meta-b.test",
            EncryptedMetadataBase64: null,
            Members: new[] { new FederatedGroupMemberRouteDto(_gmPeerAcct.AccountId, "meta-b.test", "admin", true), new FederatedGroupMemberRouteDto(reg.UserId, "meta-a.test", "member", true) },
            Ops: new[] { new FederatedGroupOpDto(1, Convert.ToBase64String(s2sGenBody), Convert.ToBase64String(_gmPeerPhone.SignP256(GroupMembershipCodec.SigMessage(s2sGenBody))), _gmPeerAcct.AccountId, _gmPeerPhone.Id, DateTimeOffset.UtcNow) }), JsonOpts);
        using (var s2sNullReq = SignS2S(peerSigner, HttpMethod.Post, s2sPath, "meta-b.test", "meta-a.test", s2sNullBody))
        {
            var s2sNullResp = await client.SendAsync(s2sNullReq);
            Assert.Equal(HttpStatusCode.OK, s2sNullResp.StatusCode);
        }
    }

    private static HttpRequestMessage SignS2S(
        Ed25519FederationSigner peerSigner,
        HttpMethod method,
        string pathAndQuery,
        string originDomain,
        string destDomain,
        string jsonBody)
    {
        var bodyBytes = Encoding.UTF8.GetBytes(jsonBody);
        var signed = S2SRequestSigner.Sign(peerSigner, method.Method, pathAndQuery, bodyBytes, originDomain, destDomain);
        var req = new HttpRequestMessage(method, pathAndQuery)
        {
            Content = new StringContent(jsonBody, Encoding.UTF8, "application/json"),
        };
        req.Headers.TryAddWithoutValidation(S2SHeaders.Origin, signed.OriginDomain);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Destination, signed.DestinationDomain);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Timestamp, signed.TimestampMs.ToString(System.Globalization.CultureInfo.InvariantCulture));
        req.Headers.TryAddWithoutValidation(S2SHeaders.Nonce, signed.Nonce);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Signature, signed.SignatureBase64);
        return req;

    }
}
