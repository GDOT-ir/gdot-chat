using GdotChat.Application.Options;
using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GdotChat.Api.Controllers;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Infrastructure.Federation;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Xunit;

namespace GdotChat.Tests.Federation;

[Collection("Integration")]
public sealed class FederationControllersTests
{
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
    };

    private readonly GdotChatWebApplicationFactory _baseFactory;

    public FederationControllersTests(GdotChatWebApplicationFactory baseFactory)
    {
        _baseFactory = baseFactory;
    }

    private sealed class StubFederationHttpClient : IFederationHttpClient
    {
        public Func<string, HttpMethod, string, string?, string?, Task<S2SHttpResult>> Handler { get; set; } =
            (_, _, _, _, _) => Task.FromResult(new S2SHttpResult(false, 503, string.Empty, "unconfigured"));

        public ConcurrentQueue<(string Peer, string Method, string Path, string? IdempotencyKey)> Calls { get; } = new();

        public Task<S2SHttpResult> SendSignedAsync(
            string targetPeerDomain,
            HttpMethod method,
            string pathAndQuery,
            string? jsonBody = null,
            string? idempotencyKey = null,
            CancellationToken ct = default)
        {
            Calls.Enqueue((targetPeerDomain, method.Method, pathAndQuery, idempotencyKey));
            return Handler(targetPeerDomain, method, pathAndQuery, jsonBody, idempotencyKey);
        }

        public Func<string, HttpMethod, string, IReadOnlyDictionary<string, string>?, Task<S2SBinaryResult>> BinaryHandler { get; set; } =
            (_, _, _, _) => Task.FromResult(new S2SBinaryResult(false, 503, Array.Empty<byte>(), ErrorMessage: "unconfigured"));

        public Task<S2SBinaryResult> SendSignedBinaryAsync(
            string targetPeerDomain,
            HttpMethod method,
            string pathAndQuery,
            IReadOnlyDictionary<string, string>? extraHeaders = null,
            long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes,
            CancellationToken ct = default)
        {
            Calls.Enqueue((targetPeerDomain, method.Method, pathAndQuery, null));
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
            Calls.Enqueue((targetPeerDomain, method.Method, pathAndQuery, null));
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

    private static HttpRequestMessage BuildSignedRequest(
        Ed25519FederationSigner signer,
        HttpMethod method,
        string pathAndQuery,
        string originDomain,
        string destDomain,
        object? jsonPayload = null,
        string? idempotencyKey = null)
    {
        var bodyStr = jsonPayload is null ? string.Empty : JsonSerializer.Serialize(jsonPayload, JsonOpts);
        var bodyBytes = string.IsNullOrEmpty(bodyStr) ? Array.Empty<byte>() : Encoding.UTF8.GetBytes(bodyStr);
        var signed = S2SRequestSigner.Sign(signer, method.Method, pathAndQuery, bodyBytes, originDomain, destDomain);

        var req = new HttpRequestMessage(method, pathAndQuery);
        req.Headers.Add(S2SHeaders.Origin, signed.OriginDomain);
        req.Headers.Add(S2SHeaders.Destination, signed.DestinationDomain);
        req.Headers.Add(S2SHeaders.Timestamp, signed.TimestampMs.ToString());
        req.Headers.Add(S2SHeaders.Nonce, signed.Nonce);
        req.Headers.Add(S2SHeaders.Signature, signed.SignatureBase64);
        if (!string.IsNullOrWhiteSpace(idempotencyKey))
            req.Headers.Add(S2SHeaders.IdempotencyKey, idempotencyKey);
        if (bodyBytes.Length > 0)
            req.Content = new StringContent(bodyStr, Encoding.UTF8, "application/json");
        return req;
    }

    [Fact]
    public async Task DefaultDisabledFederation_Returns404OnWellKnownAndS2S_AndDisabledOnInfo()
    {
        var client = _baseFactory.CreateClient();

        var wellKnown = await client.GetAsync("/.well-known/gdot-federation");
        Assert.Equal(HttpStatusCode.NotFound, wellKnown.StatusCode);

        var info = await client.GetFromJsonAsync<FederationServerInfoDto>("/v1/federation/info");
        Assert.NotNull(info);
        Assert.False(info!.Enabled);

        var s2s = await client.GetAsync("/v1/s2s/users/anyone");
        Assert.Equal(HttpStatusCode.NotFound, s2s.StatusCode);

        var srvInfo = await client.GetFromJsonAsync<ServerInfoController.ServerInfoDto>("/v1/server/info");
        Assert.NotNull(srvInfo);
        Assert.False(srvInfo!.FederationEnabled);
    }

    [Fact]
    public async Task EnabledFederation_S2S_Lookup_Prekeys_AndMessageDeliveryWithIdempotency()
    {
        var peerSeed = RandomNumberGenerator.GetBytes(32);
        using var peerSigner = new Ed25519FederationSigner(peerSeed);
        var peerPub = Convert.ToBase64String(peerSigner.PublicKey);

        using var factory = CreateFederatedFactory("server-b.example", "server-a.example", peerPub);
        var client = factory.CreateClient();

        // 1. Discovery endpoints & ServerInfo
        var wellKnown = await client.GetFromJsonAsync<FederationServerInfoDto>("/.well-known/gdot-federation");
        Assert.NotNull(wellKnown);
        Assert.True(wellKnown!.Enabled);
        Assert.Equal("server-b.example", wellKnown.ServerDomain);
        Assert.Equal(32, Convert.FromBase64String(wellKnown.FederationPublicKey).Length);

        var srvInfo = await client.GetFromJsonAsync<ServerInfoController.ServerInfoDto>("/v1/server/info");
        Assert.True(srvInfo!.FederationEnabled);
        Assert.Equal("server-b.example", srvInfo.ServerDomain);

        // 2. Register a local user on Server B
        var regClient = factory.CreateClient();
        var bobUsername = $"bob_{Guid.NewGuid():N}"[..16];
        var bob = await regClient.RegisterAsync(TestData.CreateRegisterRequest(bobUsername));

        // Raw HTTP client WITHOUT X-Gdot-Client header (S2S must bypass client version gate)
        var s2sClient = factory.CreateClient();
        s2sClient.DefaultRequestHeaders.Remove(GdotChat.Api.Middleware.ClientVersionGateMiddleware.HeaderName);

        // 3. Unsigned S2S call is rejected with 401
        var unsignedRes = await s2sClient.GetAsync($"/v1/s2s/users/{bobUsername}");
        Assert.Equal(HttpStatusCode.Unauthorized, unsignedRes.StatusCode);

        // 4. Signed S2S user lookup returns user, device list, KT inclusion & checkpoint
        using var lookupReq = BuildSignedRequest(peerSigner, HttpMethod.Get, $"/v1/s2s/users/{bobUsername}", "server-a.example", "server-b.example");
        var lookupRes = await s2sClient.SendAsync(lookupReq);
        Assert.Equal(HttpStatusCode.OK, lookupRes.StatusCode);
        var lookupDto = await lookupRes.Content.ReadFromJsonAsync<S2SUserLookupResponse>(JsonOpts);
        Assert.NotNull(lookupDto);
        Assert.Equal(bob.UserId, lookupDto!.UserId);
        Assert.Equal("server-b.example", lookupDto.ServerDomain);
        Assert.NotNull(lookupDto.LatestDeviceList);
        Assert.NotNull(lookupDto.KtInclusion);
        Assert.NotNull(lookupDto.KtCheckpoint);

        // 5. Signed S2S prekeys fetch
        using var prekeyReq = BuildSignedRequest(peerSigner, HttpMethod.Get, $"/v1/s2s/users/{bob.UserId:D}/prekeys", "server-a.example", "server-b.example");
        var prekeyRes = await s2sClient.SendAsync(prekeyReq);
        Assert.Equal(HttpStatusCode.OK, prekeyRes.StatusCode);
        var prekeyDto = await prekeyRes.Content.ReadFromJsonAsync<S2SPreKeyBundlesResponse>(JsonOpts);
        Assert.NotNull(prekeyDto);
        Assert.NotEmpty(prekeyDto!.Bundles);

        // 6. Signed S2S 1:1 message delivery + idempotency deduplication
        var idemKey = $"msg-{Guid.NewGuid():N}";
        var deliverBody = new S2SDeliverMessageRequest(
            IdempotencyKey: idemKey,
            OriginServerDomain: "server-a.example",
            RecipientUserId: bob.UserId,
            RecipientDeviceId: bob.DeviceId,
            MessageType: 3,
            CiphertextBase64: Convert.ToBase64String(Encoding.UTF8.GetBytes("encrypted-payload-bytes")),
            Sealed: false);

        using var msgReq1 = BuildSignedRequest(peerSigner, HttpMethod.Post, "/v1/s2s/messages", "server-a.example", "server-b.example", deliverBody, idemKey);
        var msgRes1 = await s2sClient.SendAsync(msgReq1);
        Assert.Equal(HttpStatusCode.Created, msgRes1.StatusCode);
        var delivered1 = await msgRes1.Content.ReadFromJsonAsync<S2SDeliverMessageResponse>(JsonOpts);
        Assert.False(delivered1!.Deduplicated);

        // Retry with same IdempotencyKey -> deduplicated!
        using var msgReq2 = BuildSignedRequest(peerSigner, HttpMethod.Post, "/v1/s2s/messages", "server-a.example", "server-b.example", deliverBody, idemKey);
        var msgRes2 = await s2sClient.SendAsync(msgReq2);
        Assert.Equal(HttpStatusCode.OK, msgRes2.StatusCode);
        var delivered2 = await msgRes2.Content.ReadFromJsonAsync<S2SDeliverMessageResponse>(JsonOpts);
        Assert.True(delivered2!.Deduplicated);
        Assert.Equal(delivered1.EnvelopeId, delivered2.EnvelopeId);

        // Verify OriginServerDomain persisted on envelope
        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var env = await db.MessageEnvelopes.FirstAsync(e => e.Id == delivered1.EnvelopeId);
            Assert.Equal("server-a.example", env.OriginServerDomain);
        }

        // 7. Spoofed OriginServerDomain in payload is rejected with 403
        var spoofBody = deliverBody with { IdempotencyKey = $"spoof-{Guid.NewGuid():N}", OriginServerDomain = "spoofed.example" };
        using var spoofReq = BuildSignedRequest(peerSigner, HttpMethod.Post, "/v1/s2s/messages", "server-a.example", "server-b.example", spoofBody);
        var spoofRes = await s2sClient.SendAsync(spoofReq);
        Assert.Equal(HttpStatusCode.Forbidden, spoofRes.StatusCode);
    }

    [Fact]
    public async Task FederationProxy_Status_Lookup_AndOutboxRetryDelivery()
    {
        var peerSeed = RandomNumberGenerator.GetBytes(32);
        using var peerSigner = new Ed25519FederationSigner(peerSeed);
        var peerPub = Convert.ToBase64String(peerSigner.PublicKey);

        var stubHttp = new StubFederationHttpClient();
        var remoteEnvId = Guid.NewGuid();
        var remoteUserId = Guid.NewGuid();
        var remoteDeviceId = Guid.NewGuid();
        var attempt = 0;

        stubHttp.Handler = (peer, method, path, _, _) =>
        {
            if (method == HttpMethod.Get && path.StartsWith("/v1/s2s/users/bob"))
            {
                var lookup = new S2SUserLookupResponse(
                    remoteUserId, "bob", peer, Guid.NewGuid().ToString(),
                    null, null, null,
                    new FederationServerInfoDto(1, true, peer, Guid.NewGuid().ToString(), peerPub, "kt-pub", null, null, [], 0, []));
                return Task.FromResult(new S2SHttpResult(true, 200, JsonSerializer.Serialize(lookup, JsonOpts)));
            }
            if (method == HttpMethod.Post && path == "/v1/s2s/messages")
            {
                attempt++;
                if (attempt == 1)
                    return Task.FromResult(new S2SHttpResult(false, 503, string.Empty, "peer temporarily down"));
                var resp = new S2SDeliverMessageResponse(remoteEnvId, false);
                return Task.FromResult(new S2SHttpResult(true, 201, JsonSerializer.Serialize(resp, JsonOpts)));
            }
            return Task.FromResult(new S2SHttpResult(false, 404, string.Empty, "not found"));
        };

        using var factory = CreateFederatedFactory("server-a.example", "server-b.example", peerPub, stubHttp);
        var regClient = factory.CreateClient();
        var alice = await regClient.RegisterAsync();

        var aliceClient = factory.CreateClient();
        aliceClient.SetBearer(alice.AccessToken);

        // Status
        var status = await aliceClient.GetFromJsonAsync<FederationStatusDto>("/v1/federation/status");
        Assert.NotNull(status);
        Assert.True(status!.Enabled);
        Assert.Contains("server-b.example", status.Peers);

        // Lookup allow-listed peer
        var lookupRes = await aliceClient.GetAsync("/v1/federation/lookup?handle=bob@server-b.example");
        Assert.Equal(HttpStatusCode.OK, lookupRes.StatusCode);

        // Lookup non-allow-listed peer -> 403
        var blockedRes = await aliceClient.GetAsync("/v1/federation/lookup?handle=eve@unknown.example");
        Assert.Equal(HttpStatusCode.Forbidden, blockedRes.StatusCode);

        // Send message: first attempt gets 503 -> queued as pending in federated_outbox
        var sendReq = new FederatedSendMessageRequest(
            RecipientServerDomain: "server-b.example",
            RecipientUserId: remoteUserId,
            RecipientDeviceId: remoteDeviceId,
            MessageType: 3,
            CiphertextBase64: Convert.ToBase64String(Encoding.UTF8.GetBytes("ciphertext")),
            ClientMessageId: $"client-{Guid.NewGuid():N}");

        var sendRes = await aliceClient.PostAsJsonAsync("/v1/federation/messages", sendReq);
        Assert.Equal(HttpStatusCode.Accepted, sendRes.StatusCode);
        var sendDto = await sendRes.Content.ReadFromJsonAsync<FederatedSendMessageResponse>(JsonOpts);
        Assert.Equal("pending", sendDto!.Status);

        // Make outbox item due now and run FederatedOutboxWorker once -> delivers on 2nd attempt!
        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var item = await db.FederatedOutbox.FirstAsync(o => o.Id == sendDto.OutboxId);
            item.NextAttemptAt = DateTimeOffset.UtcNow.AddSeconds(-1);
            await db.SaveChangesAsync();
        }

        var worker = factory.Services.GetServices<Microsoft.Extensions.Hosting.IHostedService>()
            .OfType<FederatedOutboxWorker>()
            .Single();
        var processed = await worker.ProcessPendingBatchAsync();
        Assert.True(processed >= 1);

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var item = await db.FederatedOutbox.FirstAsync(o => o.Id == sendDto.OutboxId);
            Assert.Equal("delivered", item.Status);
            Assert.Equal(2, item.AttemptCount);
        }
    }
}
