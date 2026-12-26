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
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace GdotChat.Tests.Federation;

/// <summary>
/// FEAT-45: Real PostgreSQL regression tests proving inbound federated group message delivery
/// updates ChatGroup.LastActivityAt atomically and monotonically, keeping /v1/groups sorting
/// consistent with local SendSealedGroupMessageAsync delivery.
/// </summary>
[Collection("Integration")]
public sealed class FederatedGroupLastActivityFeat45Tests
{
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
    };

    private readonly GdotChatWebApplicationFactory _baseFactory;

    public FederatedGroupLastActivityFeat45Tests(GdotChatWebApplicationFactory baseFactory)
    {
        _baseFactory = baseFactory;
    }

    private sealed class StubFedHttp : IFederationHttpClient
    {
        public Task<S2SHttpResult> SendSignedAsync(
            string peerDomain, HttpMethod method, string endpointPathAndQuery,
            string? jsonBody = null, string? idempotencyKey = null, CancellationToken ct = default) =>
            Task.FromResult(new S2SHttpResult(true, 200, "{}"));

        public Task<S2SBinaryResult> SendSignedBinaryAsync(
            string peerDomain, HttpMethod method, string endpointPathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null,
            long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
            CancellationToken ct = default) =>
            Task.FromResult(new S2SBinaryResult(false, 404, [], ErrorMessage: "unused"));

        public Task<S2SStreamResult> SendSignedStreamAsync(
            string peerDomain, HttpMethod method, string endpointPathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null,
            long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
            CancellationToken ct = default) =>
            Task.FromResult(S2SStreamResult.Failure(404, "unused"));
    }

    private WebApplicationFactory<Program> CreateFactory(Ed25519FederationSigner peerSigner)
    {
        var serverSeed = RandomNumberGenerator.GetBytes(32);
        return _baseFactory.WithWebHostBuilder(b =>
        {
            b.UseSetting("Federation:Enabled", "true");
            b.UseSetting("Federation:ServerDomain", "local.f45.test");
            b.UseSetting("Federation:SigningPrivateKeyBase64", Convert.ToBase64String(serverSeed));
            b.UseSetting("Federation:AllowPrivateAddresses", "true");
            b.UseSetting("Federation:OutboxPollIntervalMs", "60000");
            b.UseSetting("Federation:Peers:0:Domain", "peer.f45.test");
            b.UseSetting("Federation:Peers:0:BaseUrl", "http://127.0.0.1:5989");
            b.UseSetting("Federation:Peers:0:PublicKeyBase64", Convert.ToBase64String(peerSigner.PublicKey));
            b.UseSetting("Federation:Peers:0:Enabled", "true");
            b.UseSetting("Federation:Peers:0:AllowGroups", "true");
            b.UseSetting("RateLimits:GroupMutatePermitLimit", "500");
            b.ConfigureServices(services =>
            {
                services.RemoveAll<IFederationHttpClient>();
                services.AddSingleton<IFederationHttpClient>(new StubFedHttp());
            });
        });
    }

    private static HttpRequestMessage SignedS2S(
        Ed25519FederationSigner signer,
        HttpMethod method,
        string pathAndQuery,
        string origin,
        string dest,
        object payload)
    {
        var body = JsonSerializer.Serialize(payload, JsonOpts);
        var bytes = Encoding.UTF8.GetBytes(body);
        var req = new HttpRequestMessage(method, pathAndQuery)
        {
            Content = new ByteArrayContent(bytes) { Headers = { { "Content-Type", "application/json" } } },
        };
        var signed = S2SRequestSigner.Sign(signer, method.Method, pathAndQuery, bytes, origin, dest);
        req.Headers.Add(S2SHeaders.Origin, signed.OriginDomain);
        req.Headers.Add(S2SHeaders.Destination, signed.DestinationDomain);
        req.Headers.Add(S2SHeaders.Timestamp, signed.TimestampMs.ToString());
        req.Headers.Add(S2SHeaders.Nonce, signed.Nonce);
        req.Headers.Add(S2SHeaders.Signature, signed.SignatureBase64);
        return req;
    }

    [Fact]
    public async Task InboundFederatedGroupDelivery_BumpsLastActivityAtMonotonically_AndMatchesLocalSortOrder()
    {
        using var peerSigner = new Ed25519FederationSigner(RandomNumberGenerator.GetBytes(32));
        using var factory = CreateFactory(peerSigner);
        using var anon = factory.CreateClient();

        var suffix = Guid.NewGuid().ToString("N")[..10];
        var alice = await anon.RegisterAsync(TestData.CreateRegisterRequest($"f45_a_{suffix}"));
        var bob = await anon.RegisterAsync(TestData.CreateRegisterRequest($"f45_b_{suffix}"));
        using var aliceClient = TestFlows.ClientFor(factory, alice);

        var g1 = await SignedGroup.CreateAsync(aliceClient, alice, [bob], null);
        var g2 = await SignedGroup.CreateAsync(aliceClient, alice, [bob], null);

        var g1Key = RandomNumberGenerator.GetBytes(16);
        var g2Key = RandomNumberGenerator.GetBytes(16);
        var wrongKey = RandomNumberGenerator.GetBytes(16);
        var oldTime = DateTimeOffset.UtcNow.AddMinutes(-30);
        var midTime = DateTimeOffset.UtcNow.AddMinutes(-10);

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var row1 = await db.ChatGroups.SingleAsync(g => g.Id == g1.Id);
            row1.LastActivityAt = oldTime;
            row1.DeliveryAccessKeyHash = SenderCertCodec.HashDeliveryAccessKey(g1Key);

            var row2 = await db.ChatGroups.SingleAsync(g => g.Id == g2.Id);
            row2.LastActivityAt = midTime;
            row2.DeliveryAccessKeyHash = SenderCertCodec.HashDeliveryAccessKey(g2Key);

            db.FederatedGroupRoutes.Add(new FederatedGroupRoute
            {
                Id = Guid.NewGuid(),
                GroupId = g1.Id,
                HomeServerDomain = "peer.f45.test",
                RemoteUserId = alice.UserId,
                RemoteServerDomain = "local.f45.test",
                Role = "admin",
                JoinedAt = oldTime,
            });
            await db.SaveChangesAsync();
        }

        // Initial order: G2 (newer) before G1 (older).
        var initialList = await aliceClient.GetFromJsonAsync<GroupListPageDto>("/v1/groups", JsonOpts);
        Assert.NotNull(initialList);
        var initialItems = initialList.Items.ToList();
        Assert.True(initialItems.FindIndex(x => x.Id == g2.Id) < initialItems.FindIndex(x => x.Id == g1.Id));

        // 1. Rejected inbound batch (bad delivery access key) must NOT bump LastActivityAt.
        var badReq = SignedS2S(peerSigner, HttpMethod.Post, $"/v1/s2s/groups/{g1.Id}/messages", "peer.f45.test", "local.f45.test",
            new S2SGroupMessagesRequest("peer.f45.test", [
                new S2SGroupMessageItemDto($"bad-{suffix}", alice.UserId, alice.DeviceId, 0, TestData.B64(24),
                    Sealed: true, DeliveryAccessKeyBase64: Convert.ToBase64String(wrongKey)),
            ]));
        var badRes = await anon.SendAsync(badReq);
        Assert.Equal(HttpStatusCode.OK, badRes.StatusCode);
        var badBody = await badRes.Content.ReadFromJsonAsync<S2SGroupMessagesResponse>(JsonOpts);
        Assert.NotNull(badBody);
        Assert.Equal("DELIVERY_ACCESS_KEY_MISMATCH", badBody.Results[0].Error);

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var afterBad = (await db.ChatGroups.AsNoTracking().SingleAsync(g => g.Id == g1.Id)).LastActivityAt;
            Assert.Equal(oldTime.ToUnixTimeMilliseconds(), afterBad.ToUnixTimeMilliseconds());
        }

        // 2. Empty batch must NOT bump LastActivityAt.
        var emptyReq = SignedS2S(peerSigner, HttpMethod.Post, $"/v1/s2s/groups/{g1.Id}/messages", "peer.f45.test", "local.f45.test",
            new S2SGroupMessagesRequest("peer.f45.test", []));
        Assert.Equal(HttpStatusCode.BadRequest, (await anon.SendAsync(emptyReq)).StatusCode);

        // 3. Valid inbound sealed federated group envelope bumps G1.LastActivityAt and flips sort order.
        var idemOk = $"ok-{suffix}";
        var beforeValid = DateTimeOffset.UtcNow.AddSeconds(-2);
        var okReq = SignedS2S(peerSigner, HttpMethod.Post, $"/v1/s2s/groups/{g1.Id}/messages", "peer.f45.test", "local.f45.test",
            new S2SGroupMessagesRequest("peer.f45.test", [
                new S2SGroupMessageItemDto(idemOk, alice.UserId, alice.DeviceId, 0, TestData.B64(24),
                    Sealed: true, DeliveryAccessKeyBase64: Convert.ToBase64String(g1Key)),
            ]));
        var okRes = await anon.SendAsync(okReq);
        Assert.Equal(HttpStatusCode.OK, okRes.StatusCode);
        var okBody = await okRes.Content.ReadFromJsonAsync<S2SGroupMessagesResponse>(JsonOpts);
        Assert.NotNull(okBody);
        Assert.NotNull(okBody.Results[0].EnvelopeId);
        Assert.False(okBody.Results[0].Deduplicated);

        DateTimeOffset bumpedAt;
        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            bumpedAt = (await db.ChatGroups.AsNoTracking().SingleAsync(g => g.Id == g1.Id)).LastActivityAt;
            Assert.True(bumpedAt >= beforeValid, $"Expected G1.LastActivityAt ({bumpedAt:O}) >= {beforeValid:O}");
        }

        var listAfterFed = await aliceClient.GetFromJsonAsync<GroupListPageDto>("/v1/groups", JsonOpts);
        Assert.NotNull(listAfterFed);
        var itemsAfterFed = listAfterFed.Items.ToList();
        Assert.True(itemsAfterFed.FindIndex(x => x.Id == g1.Id) < itemsAfterFed.FindIndex(x => x.Id == g2.Id),
            "Federated inbound group message must sort G1 ahead of G2.");

        // 4. Deduplicated replay must NOT bump LastActivityAt further.
        var replayReq = SignedS2S(peerSigner, HttpMethod.Post, $"/v1/s2s/groups/{g1.Id}/messages", "peer.f45.test", "local.f45.test",
            new S2SGroupMessagesRequest("peer.f45.test", [
                new S2SGroupMessageItemDto(idemOk, alice.UserId, alice.DeviceId, 0, TestData.B64(24),
                    Sealed: true, DeliveryAccessKeyBase64: Convert.ToBase64String(g1Key)),
            ]));
        var replayRes = await anon.SendAsync(replayReq);
        Assert.Equal(HttpStatusCode.OK, replayRes.StatusCode);
        var replayBody = await replayRes.Content.ReadFromJsonAsync<S2SGroupMessagesResponse>(JsonOpts);
        Assert.NotNull(replayBody);
        Assert.True(replayBody.Results[0].Deduplicated);

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var afterReplay = (await db.ChatGroups.AsNoTracking().SingleAsync(g => g.Id == g1.Id)).LastActivityAt;
            Assert.Equal(bumpedAt.ToUnixTimeMilliseconds(), afterReplay.ToUnixTimeMilliseconds());
        }

        // 5. Monotonicity: a future LastActivityAt must never move backward on a subsequent delivery.
        var futureTime = DateTimeOffset.UtcNow.AddMinutes(10);
        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var row1 = await db.ChatGroups.SingleAsync(g => g.Id == g1.Id);
            row1.LastActivityAt = futureTime;
            await db.SaveChangesAsync();
        }

        var monoReq = SignedS2S(peerSigner, HttpMethod.Post, $"/v1/s2s/groups/{g1.Id}/messages", "peer.f45.test", "local.f45.test",
            new S2SGroupMessagesRequest("peer.f45.test", [
                new S2SGroupMessageItemDto($"mono-{suffix}", alice.UserId, alice.DeviceId, 0, TestData.B64(24),
                    Sealed: true, DeliveryAccessKeyBase64: Convert.ToBase64String(g1Key)),
            ]));
        Assert.Equal(HttpStatusCode.OK, (await anon.SendAsync(monoReq)).StatusCode);

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var afterMono = (await db.ChatGroups.AsNoTracking().SingleAsync(g => g.Id == g1.Id)).LastActivityAt;
            Assert.Equal(futureTime.ToUnixTimeMilliseconds(), afterMono.ToUnixTimeMilliseconds());
        }
    }
}

