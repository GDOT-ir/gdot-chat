using GdotChat.Application.Options;
using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Identity;
using GdotChat.Infrastructure.Federation;
using GdotChat.Tests.Identity;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Xunit;

namespace GdotChat.Tests.Federation;

[Collection("Integration")]
public sealed class FederationMediaAndGroupsTests
{
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
    };

    private readonly GdotChatWebApplicationFactory _baseFactory;

    public FederationMediaAndGroupsTests(GdotChatWebApplicationFactory baseFactory)
    {
        _baseFactory = baseFactory;
    }


    private sealed class StubRemoteDeviceListResolver(Func<Guid, string, DeviceListResolutionResult> handler) : IRemoteDeviceListResolver
    {
        public Task<DeviceListResolutionResult> ResolveAsync(Guid userId, string serverDomain, CancellationToken ct = default) =>
            Task.FromResult(handler(userId, serverDomain));
    }

    private sealed class StubFederationHttpClient : IFederationHttpClient
    {
        public Func<string, HttpMethod, string, string?, string?, Task<S2SHttpResult>> Handler { get; set; } =
            (_, _, _, _, _) => Task.FromResult(new S2SHttpResult(false, 503, string.Empty, "unconfigured"));

        public Func<string, HttpMethod, string, IReadOnlyDictionary<string, string>?, Task<S2SBinaryResult>> BinaryHandler { get; set; } =
            (_, _, _, _) => Task.FromResult(new S2SBinaryResult(false, 503, Array.Empty<byte>(), ErrorMessage: "unconfigured"));

        public ConcurrentQueue<(string Peer, string Method, string Path)> Calls { get; } = new();

        public Task<S2SHttpResult> SendSignedAsync(
            string targetPeerDomain,
            HttpMethod method,
            string pathAndQuery,
            string? jsonBody = null,
            string? idempotencyKey = null,
            CancellationToken ct = default)
        {
            Calls.Enqueue((targetPeerDomain, method.Method, pathAndQuery));
            return Handler(targetPeerDomain, method, pathAndQuery, jsonBody, idempotencyKey);
        }

        public Task<S2SBinaryResult> SendSignedBinaryAsync(
            string targetPeerDomain,
            HttpMethod method,
            string pathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null,
            long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
            CancellationToken ct = default)
        {
            Calls.Enqueue((targetPeerDomain, method.Method, pathAndQuery));
            return BinaryHandler(targetPeerDomain, method, pathAndQuery, extraHeaders);
        }

        public async Task<S2SStreamResult> SendSignedStreamAsync(
            string targetPeerDomain,
            HttpMethod method,
            string pathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null,
            long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
            CancellationToken ct = default)
        {
            Calls.Enqueue((targetPeerDomain, method.Method, pathAndQuery));
            var bin = await BinaryHandler(targetPeerDomain, method, pathAndQuery, extraHeaders);
            if (!bin.IsSuccess)
                return S2SStreamResult.Failure(bin.StatusCode, bin.ErrorMessage);
            return S2SStreamResult.Success(
                bin.StatusCode,
                new MemoryStream(bin.Body, writable: false),
                bin.Body.LongLength,
                bin.ContentType,
                bin.Headers);
        }
    }

    private WebApplicationFactory<Program> CreateFederatedFactory(
        string serverDomain,
        string peerDomain,
        string peerPubBase64,
        StubFederationHttpClient? stubHttp = null)
    {
        var serverSeed = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));
        return _baseFactory.WithWebHostBuilder(builder =>
        {
            builder.UseSetting("Federation:Enabled", "true");
            builder.UseSetting("Federation:ServerDomain", serverDomain);
            builder.UseSetting("Federation:SigningPrivateKeyBase64", serverSeed);
            builder.UseSetting("Federation:AllowPrivateAddresses", "true");
            builder.UseSetting("Federation:OutboxPollIntervalMs", "60000");
            builder.UseSetting("Federation:Peers:0:Domain", peerDomain);
            builder.UseSetting("Federation:Peers:0:BaseUrl", "http://127.0.0.1:5999");
            builder.UseSetting("Federation:Peers:0:PublicKeyBase64", peerPubBase64);
            builder.UseSetting("Federation:Peers:0:Enabled", "true");

            if (stubHttp is not null)
            {
                builder.ConfigureServices(services =>
                {
                    services.RemoveAll<IFederationHttpClient>();
                    services.AddSingleton<IFederationHttpClient>(stubHttp);
                });
            }
        });
    }

    private static HttpRequestMessage BuildSignedS2SRequest(
        Ed25519FederationSigner peerSigner,
        HttpMethod method,
        string pathAndQuery,
        string originDomain,
        string destDomain,
        string? jsonBody = null,
        IReadOnlyDictionary<string, string>? extraHeaders = null)
    {
        var bodyBytes = string.IsNullOrEmpty(jsonBody) ? Array.Empty<byte>() : Encoding.UTF8.GetBytes(jsonBody);
        var signed = S2SRequestSigner.Sign(peerSigner, method.Method, pathAndQuery, bodyBytes, originDomain, destDomain);

        var req = new HttpRequestMessage(method, pathAndQuery);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Origin, signed.OriginDomain);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Destination, signed.DestinationDomain);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Timestamp, signed.TimestampMs.ToString(System.Globalization.CultureInfo.InvariantCulture));
        req.Headers.TryAddWithoutValidation(S2SHeaders.Nonce, signed.Nonce);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Signature, signed.SignatureBase64);
        if (extraHeaders is not null)
        {
            foreach (var (k, v) in extraHeaders)
                req.Headers.TryAddWithoutValidation(k, v);
        }
        if (bodyBytes.Length > 0)
            req.Content = new StringContent(jsonBody!, Encoding.UTF8, "application/json");
        return req;
    }

    [Fact]
    public void AttachmentCapabilityToken_IsDeterministicAndRejectsTampering()
    {
        using var signer = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        using var otherSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        var attId = Guid.NewGuid();

        var tok1 = FederationAttachmentToken.Compute(signer, attId);
        var tok2 = FederationAttachmentToken.Compute(signer, attId);
        Assert.Equal(tok1, tok2);
        Assert.True(FederationAttachmentToken.Verify(signer, attId, tok1));
        Assert.False(FederationAttachmentToken.Verify(signer, Guid.NewGuid(), tok1));
        Assert.False(FederationAttachmentToken.Verify(otherSigner, attId, tok1));
        Assert.False(FederationAttachmentToken.Verify(signer, attId, tok1 + "x"));
        Assert.False(FederationAttachmentToken.Verify(signer, attId, null));
    }

    [Fact]
    public void GroupMembershipCodec_V1BackwardCompatible_AndV2RoundTripsServerDomains()
    {
        var groupId = Guid.NewGuid();
        var alice = Guid.NewGuid();
        var bob = Guid.NewGuid();
        var deviceId = Guid.NewGuid();
        var mikA = RandomNumberGenerator.GetBytes(32);
        var mikB = RandomNumberGenerator.GetBytes(32);

        // V1 (no server domains) encodes with version byte 1
        var v1Body = new GroupMembershipCodec.Body(
            groupId, 1, new byte[32], GroupMembershipCodec.Op.Genesis,
            alice, deviceId, 1,
            new[] { new GroupMembershipCodec.MemberPin(alice, GroupMembershipCodec.Role.Admin, mikA) },
            null, null, null);
        var v1Raw = GroupMembershipCodec.Encode(v1Body);
        Assert.Equal(GroupMembershipCodec.Version, v1Raw[0]);
        var v1Decoded = GroupMembershipCodec.Decode(v1Raw);
        Assert.Null(v1Decoded.Members![0].ServerDomain);

        // V2 (with server domains) encodes with version byte 2 and preserves domains
        var v2Body = new GroupMembershipCodec.Body(
            groupId, 1, new byte[32], GroupMembershipCodec.Op.Genesis,
            alice, deviceId, 1,
            new[]
            {
                new GroupMembershipCodec.MemberPin(alice, GroupMembershipCodec.Role.Admin, mikA, "server-a.example"),
                new GroupMembershipCodec.MemberPin(bob, GroupMembershipCodec.Role.Member, mikB, "SERVER-B.EXAMPLE"),
            },
            null, null, null);
        var v2Raw = GroupMembershipCodec.Encode(v2Body);
        Assert.Equal(GroupMembershipCodec.Version2, v2Raw[0]);
        var v2Decoded = GroupMembershipCodec.Decode(v2Raw);
        var alicePin = v2Decoded.Members!.Single(m => m.UserId == alice);
        var bobPin = v2Decoded.Members!.Single(m => m.UserId == bob);
        Assert.Equal("server-a.example", alicePin.ServerDomain);
        Assert.Equal("server-b.example", bobPin.ServerDomain);

        // Chain replay preserves server domains on Add op
        var state1 = GroupMembershipChain.Apply(GroupMembershipChain.Empty(), v2Decoded, v2Raw);
        Assert.Equal("server-b.example", state1.Members.Single(m => m.UserId == bob).ServerDomain);

        var carol = Guid.NewGuid();
        var mikC = RandomNumberGenerator.GetBytes(32);
        var addV2 = new GroupMembershipCodec.Body(
            groupId, 2, state1.LastHash, GroupMembershipCodec.Op.Add,
            alice, deviceId, 1, null, carol, mikC, null, "server-c.example");
        var addRaw = GroupMembershipCodec.Encode(addV2);
        Assert.Equal(GroupMembershipCodec.Version2, addRaw[0]);
        var addDecoded = GroupMembershipCodec.Decode(addRaw);
        Assert.Equal("server-c.example", addDecoded.SubjectServerDomain);
        var state2 = GroupMembershipChain.Apply(state1, addDecoded, addRaw);
        Assert.Equal("server-c.example", state2.Members.Single(m => m.UserId == carol).ServerDomain);
    }

    [Fact]
    public async Task S2SAttachment_RequiresValidCapabilityToken_AndStreamsEncryptedBytes()
    {
        using var peerSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        var peerPub = Convert.ToBase64String(peerSigner.PublicKey);

        await using var factory = CreateFederatedFactory("media-a.test", "media-b.test", peerPub);
        using var client = factory.CreateClient();

        // Register a local sender on media-a.test
        var reg = await client.RegisterAsync(TestData.CreateRegisterRequest($"med_{Guid.NewGuid():N}"[..16]));
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", reg.AccessToken);

        // Create a federated attachment (remote recipient does not exist locally)
        var plainSize = 1024L;
        client.DefaultRequestHeaders.TryAddWithoutValidation("X-Gdot-Download-Token-Hash", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
        var createResp = await client.PostAsJsonAsync("/v1/attachments", new CreateAttachmentRequest(
            RecipientUserId: Guid.NewGuid(),
            SizeBytes: plainSize,
            GroupId: null,
            Federated: true));
        Assert.Equal(HttpStatusCode.Created, createResp.StatusCode);
        var created = await createResp.Content.ReadFromJsonAsync<CreateAttachmentResponse>(JsonOpts);
        Assert.NotNull(created);
        Assert.False(string.IsNullOrWhiteSpace(created!.FederationDownloadToken));

        // Upload encrypted chunk (plainSize + 16-byte GCM tag)
        var ciphertext = RandomNumberGenerator.GetBytes((int)plainSize + 16);
        using var putReq = new HttpRequestMessage(HttpMethod.Put, $"/v1/attachments/{created.AttachmentId}/chunks/0")
        {
            Content = new ByteArrayContent(ciphertext),
        };
        putReq.Content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
        putReq.Content.Headers.ContentLength = ciphertext.Length;
        var putResp = await client.SendAsync(putReq);
        Assert.Equal(HttpStatusCode.NoContent, putResp.StatusCode);

        var completeResp = await client.PostAsync($"/v1/attachments/{created.AttachmentId}/complete", null);
        Assert.Equal(HttpStatusCode.NoContent, completeResp.StatusCode);

        // S2S fetch with wrong token -> 403
        using var badTokReq = BuildSignedS2SRequest(
            peerSigner, HttpMethod.Get, $"/v1/s2s/attachments/{created.AttachmentId}",
            "media-b.test", "media-a.test",
            extraHeaders: new Dictionary<string, string> { [FederationAttachmentToken.HeaderName] = "wrong-token" });
        var badTokResp = await client.SendAsync(badTokReq);
        Assert.Equal(HttpStatusCode.Forbidden, badTokResp.StatusCode);

        // S2S fetch with valid capability token -> 200 + exact encrypted bytes
        using var okReq = BuildSignedS2SRequest(
            peerSigner, HttpMethod.Get, $"/v1/s2s/attachments/{created.AttachmentId}",
            "media-b.test", "media-a.test",
            extraHeaders: new Dictionary<string, string> { [FederationAttachmentToken.HeaderName] = created.FederationDownloadToken! });
        var okResp = await client.SendAsync(okReq);
        Assert.Equal(HttpStatusCode.OK, okResp.StatusCode);
        var downloaded = await okResp.Content.ReadAsByteArrayAsync();
        Assert.Equal(ciphertext, downloaded);
        Assert.Equal("1", okResp.Headers.GetValues("X-Gdot-Chunk-Count").First());
    }

    [Fact]
    public async Task ProxyAttachment_ForwardsCapabilityTokenAndStreamsFromPeer()
    {
        using var peerSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        var peerPub = Convert.ToBase64String(peerSigner.PublicKey);
        var expectedBytes = RandomNumberGenerator.GetBytes(512);
        var attId = Guid.NewGuid();
        var stub = new StubFederationHttpClient
        {
            BinaryHandler = (peer, method, path, headers) =>
            {
                Assert.Equal("media-remote.test", peer);
                Assert.Equal(HttpMethod.Get, method);
                Assert.Equal($"/v1/s2s/attachments/{attId}", path);
                Assert.Equal("cap-tok-123", headers![FederationAttachmentToken.HeaderName]);
                return Task.FromResult(new S2SBinaryResult(
                    true, 200, expectedBytes, "application/octet-stream",
                    new Dictionary<string, string> { ["X-Gdot-Chunk-Count"] = "1" }));
            },
        };

        await using var factory = CreateFederatedFactory("media-local.test", "media-remote.test", peerPub, stub);
        using var client = factory.CreateClient();
        var reg = await client.RegisterAsync(TestData.CreateRegisterRequest($"prx_{Guid.NewGuid():N}"[..16]));
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", reg.AccessToken);

        using var req = new HttpRequestMessage(HttpMethod.Get, $"/v1/federation/attachments/media-remote.test/{attId}");
        req.Headers.TryAddWithoutValidation(FederationAttachmentToken.HeaderName, "cap-tok-123");
        var resp = await client.SendAsync(req);
        Assert.Equal(HttpStatusCode.OK, resp.StatusCode);
        Assert.Equal(expectedBytes, await resp.Content.ReadAsByteArrayAsync());
    }

    [Fact]
    public async Task S2SFederatedGroups_SyncOpsAndBatchedMessagesDeliverAndDeduplicate()
    {
        using var peerSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        var peerPub = Convert.ToBase64String(peerSigner.PublicKey);

        var aliceAcct = new KitAccount();
        var alicePhone = aliceAcct.NewPhone();
        var aliceList = aliceAcct.SignMik(aliceAcct.Body(1, [aliceAcct.Entry(alicePhone, aliceAcct.MikCert(alicePhone), 1)]));
        var aliceListHash = DeviceListHashing.ListHash(aliceList.Body);
        var stubResolver = new StubRemoteDeviceListResolver((uid, dom) =>
            uid == aliceAcct.AccountId && dom == "grp-a.test"
                ? DeviceListResolutionResult.Success([new ResolvedDeviceList(1, aliceList.List.IssuedAt, aliceListHash, aliceList.Body, aliceList.List)])
                : DeviceListResolutionResult.Fail(404, "REMOTE_USER_DEVICE_LIST_NOT_FOUND"));

        await using var factory = CreateFederatedFactory("grp-b.test", "grp-a.test", peerPub)
            .WithWebHostBuilder(b => b.ConfigureServices(services =>
            {
                services.RemoveAll<IRemoteDeviceListResolver>();
                services.AddSingleton<IRemoteDeviceListResolver>(stubResolver);
            }));
        using var client = factory.CreateClient();
        var bob = await client.RegisterAsync(TestData.CreateRegisterRequest($"bob_{Guid.NewGuid():N}"[..16]));
        var (bobAcct, _) = HttpClientExtensions.KitFor(bob.DeviceId);

        var groupId = Guid.NewGuid();
        var aliceId = aliceAcct.AccountId;
        var aliceDeviceId = alicePhone.Id;
        var genesisBody = GroupMembershipCodec.Encode(new GroupMembershipCodec.Body(
            groupId, 1, new byte[32], GroupMembershipCodec.Op.Genesis,
            aliceId, aliceDeviceId, 1,
            new[]
            {
                new GroupMembershipCodec.MemberPin(aliceId, GroupMembershipCodec.Role.Admin, aliceAcct.MikPublic, "grp-a.test"),
                new GroupMembershipCodec.MemberPin(bob.UserId, GroupMembershipCodec.Role.Member, bobAcct.MikPublic, "grp-b.test"),
            },
            null, null, null));
        var genesisSig = alicePhone.SignP256(GroupMembershipCodec.SigMessage(genesisBody));

        var syncReqBody = JsonSerializer.Serialize(new S2SGroupSyncRequest(
            GroupId: groupId,
            HomeServerDomain: "grp-a.test",
            EncryptedMetadataBase64: null,
            Members: new[]
            {
                new FederatedGroupMemberRouteDto(aliceId, "grp-a.test", "admin", true),
                new FederatedGroupMemberRouteDto(bob.UserId, "grp-b.test", "member", true),
            },
            Ops: new[]
            {
                new FederatedGroupOpDto(
                    1,
                    Convert.ToBase64String(genesisBody),
                    Convert.ToBase64String(genesisSig),
                    aliceId,
                    aliceDeviceId,
                    DateTimeOffset.UtcNow),
            }), JsonOpts);

        // 1. Sync group from grp-a.test to grp-b.test
        using var syncReq = BuildSignedS2SRequest(peerSigner, HttpMethod.Post, $"/v1/s2s/groups/{groupId}/sync", "grp-a.test", "grp-b.test", syncReqBody);
        var syncResp = await client.SendAsync(syncReq);
        Assert.Equal(HttpStatusCode.OK, syncResp.StatusCode);
        var syncDto = await syncResp.Content.ReadFromJsonAsync<S2SGroupSyncResponse>(JsonOpts);
        Assert.Equal(2, syncDto!.SyncedRoutes);
        Assert.Equal(1, syncDto.SyncedOps);

        // 2. Fetch ops back via S2S
        using var opsReq = BuildSignedS2SRequest(peerSigner, HttpMethod.Get, $"/v1/s2s/groups/{groupId}/ops?afterEpoch=0", "grp-a.test", "grp-b.test");
        var opsResp = await client.SendAsync(opsReq);
        Assert.Equal(HttpStatusCode.OK, opsResp.StatusCode);
        var opsDto = await opsResp.Content.ReadFromJsonAsync<S2SGroupOpsResponse>(JsonOpts);
        Assert.Single(opsDto!.Ops);
        Assert.Equal("grp-a.test", opsDto.HomeServerDomain);

        // 3. Deliver batched group message + verify idempotency dedupe
        var msgPayload = JsonSerializer.Serialize(new S2SGroupMessagesRequest(
            OriginServerDomain: "grp-a.test",
            Envelopes: new[]
            {
                new S2SGroupMessageItemDto(
                    IdempotencyKey: "msg-batch-1",
                    RecipientUserId: bob.UserId,
                    RecipientDeviceId: bob.DeviceId,
                    MessageType: 4,
                    CiphertextBase64: Convert.ToBase64String(Encoding.UTF8.GetBytes("skdm-ciphertext")),
                    Sealed: false),
            }), JsonOpts);

        using var deliver1 = BuildSignedS2SRequest(peerSigner, HttpMethod.Post, $"/v1/s2s/groups/{groupId}/messages", "grp-a.test", "grp-b.test", msgPayload);
        var d1Resp = await client.SendAsync(deliver1);
        Assert.Equal(HttpStatusCode.OK, d1Resp.StatusCode);
        var d1 = await d1Resp.Content.ReadFromJsonAsync<S2SGroupMessagesResponse>(JsonOpts);
        Assert.Single(d1!.Results);
        Assert.NotNull(d1.Results[0].EnvelopeId);
        Assert.False(d1.Results[0].Deduplicated);

        using var deliver2 = BuildSignedS2SRequest(peerSigner, HttpMethod.Post, $"/v1/s2s/groups/{groupId}/messages", "grp-a.test", "grp-b.test", msgPayload);
        var d2Resp = await client.SendAsync(deliver2);
        Assert.Equal(HttpStatusCode.OK, d2Resp.StatusCode);
        var d2 = await d2Resp.Content.ReadFromJsonAsync<S2SGroupMessagesResponse>(JsonOpts);
        Assert.True(d2!.Results[0].Deduplicated);
        Assert.Equal(d1.Results[0].EnvelopeId, d2.Results[0].EnvelopeId);
    }
}
