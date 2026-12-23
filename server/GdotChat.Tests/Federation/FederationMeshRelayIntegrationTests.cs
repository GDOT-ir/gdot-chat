using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GdotChat.Application.DTOs;
using GdotChat.Application.Federation;
using GdotChat.Application.Options;
using GdotChat.Domain.Entities;
using GdotChat.Infrastructure.Federation;
using GdotChat.Infrastructure.Persistence;
using GdotChat.Tests.Integration;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Xunit;

namespace GdotChat.Tests.Federation;

[Collection("Integration")]
public sealed class FederationMeshRelayIntegrationTests
{
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
    };

    private readonly GdotChatWebApplicationFactory _baseFactory;

    public FederationMeshRelayIntegrationTests(GdotChatWebApplicationFactory baseFactory)
    {
        _baseFactory = baseFactory;
    }

    private sealed class PeerIdentity : IDisposable
    {
        public string Domain { get; }
        public byte[] Seed { get; }
        public Ed25519FederationSigner Signer { get; }
        public X25519FederationRelayEncryptionKey RelayKey { get; }
        public string SeedBase64 => Convert.ToBase64String(Seed);
        public string PubSign => Convert.ToBase64String(Signer.PublicKey);
        public string PubEnc => Convert.ToBase64String(RelayKey.PublicKey);

        public PeerIdentity(string domain)
        {
            Domain = domain;
            Seed = RandomNumberGenerator.GetBytes(32);
            Signer = new Ed25519FederationSigner(Seed);
            RelayKey = X25519FederationRelayEncryptionKey.FromEd25519Seed(Seed);
        }

        public void Dispose()
        {
            Signer.Dispose();
            RelayKey.Dispose();
        }
    }

    private sealed class StubHttpClient : IFederationHttpClient
    {
        public Func<string, HttpMethod, string, string?, string?, Task<S2SHttpResult>> Handler { get; set; } =
            (_, _, _, _, _) => Task.FromResult(new S2SHttpResult(false, 503, string.Empty, "unreachable"));

        public ConcurrentQueue<(string Peer, string Path, string? Body)> Calls { get; } = new();

        public Task<S2SHttpResult> SendSignedAsync(
            string targetPeerDomain,
            HttpMethod method,
            string pathAndQuery,
            string? jsonBody = null,
            string? idempotencyKey = null,
            CancellationToken ct = default)
        {
            Calls.Enqueue((targetPeerDomain, pathAndQuery, jsonBody));
            return Handler(targetPeerDomain, method, pathAndQuery, jsonBody, idempotencyKey);
        }

        public Task<S2SBinaryResult> SendSignedBinaryAsync(string targetPeerDomain, HttpMethod method, string pathAndQuery, IReadOnlyDictionary<string, string>? extraHeaders = null, long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes, CancellationToken ct = default) =>
            Task.FromResult(new S2SBinaryResult(false, 503, Array.Empty<byte>()));

        public Task<S2SStreamResult> SendSignedStreamAsync(string targetPeerDomain, HttpMethod method, string pathAndQuery, IReadOnlyDictionary<string, string>? extraHeaders = null, long maxBytes = FederationOptions.DefaultMaxAttachmentProxyBytes, CancellationToken ct = default) =>
            Task.FromResult(S2SStreamResult.Failure(503, "unconfigured"));
    }

    private sealed class MutableMonitor<T> : IOptionsMonitor<T>
    {
        public MutableMonitor(T value) => CurrentValue = value;
        public T CurrentValue { get; set; }
        public T Get(string? name) => CurrentValue;
        public IDisposable? OnChange(Action<T, string?> listener) => null;
    }

    private WebApplicationFactory<Program> CreateServer(
        PeerIdentity self,
        bool relayEnabled,
        params (PeerIdentity Peer, bool AllowRelayTransit)[] peers)
    {
        return _baseFactory.WithWebHostBuilder(builder =>
        {
            builder.UseSetting("Federation:Enabled", "true");
            builder.UseSetting("Federation:ServerDomain", self.Domain);
            builder.UseSetting("Federation:SigningPrivateKeyBase64", self.SeedBase64);
            builder.UseSetting("Federation:AllowPrivateAddresses", "true");
            builder.UseSetting("Federation:OutboxPollIntervalMs", "60000");
            builder.UseSetting("Federation:Relay:Enabled", relayEnabled ? "true" : "false");
            builder.UseSetting("Federation:Relay:DefaultMaxHops", "5");
            builder.UseSetting("Federation:Relay:MaxHopsCap", "5");
            builder.UseSetting("Federation:Relay:BlackHoleThreshold", "3");
            builder.UseSetting("Federation:Relay:BlackHoleGraceSeconds", "1");
            builder.UseSetting("Federation:Relay:GossipIntervalSeconds", "3600");
            builder.ConfigureServices(services =>
            {
                var toRemove = services.Where(d =>
                    d.ImplementationType == typeof(FederatedOutboxWorker) ||
                    d.ImplementationType == typeof(MeshRouteGossipWorker)).ToList();
                foreach (var d in toRemove) services.Remove(d);
            });

            for (var i = 0; i < peers.Length; i++)
            {
                var (p, transit) = peers[i];
                builder.UseSetting($"Federation:Peers:{i}:Domain", p.Domain);
                builder.UseSetting($"Federation:Peers:{i}:BaseUrl", $"http://127.0.0.1:{6100 + i}");
                builder.UseSetting($"Federation:Peers:{i}:PublicKeyBase64", p.PubSign);
                builder.UseSetting($"Federation:Peers:{i}:RelayEncryptionPublicKey", p.PubEnc);
                builder.UseSetting($"Federation:Peers:{i}:Enabled", "true");
                builder.UseSetting($"Federation:Peers:{i}:AllowRelayTransit", transit ? "true" : "false");
            }
        });
    }

    private static HttpRequestMessage SignedPost(PeerIdentity sender, string destinationDomain, string path, object body)
    {
        var json = JsonSerializer.Serialize(body, JsonOpts);
        var bodyBytes = Encoding.UTF8.GetBytes(json);
        var signed = S2SRequestSigner.Sign(sender.Signer, "POST", path, bodyBytes, sender.Domain, destinationDomain);

        var req = new HttpRequestMessage(HttpMethod.Post, path)
        {
            Content = new ByteArrayContent(bodyBytes)
        };
        req.Content.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("application/json");
        req.Headers.TryAddWithoutValidation(S2SHeaders.Origin, signed.OriginDomain);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Destination, signed.DestinationDomain);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Timestamp, signed.TimestampMs.ToString());
        req.Headers.TryAddWithoutValidation(S2SHeaders.Nonce, signed.Nonce);
        req.Headers.TryAddWithoutValidation(S2SHeaders.Signature, signed.SignatureBase64);
        return req;
    }

    private static async Task CleanupMeshRowsAsync(WebApplicationFactory<Program> factory, params string[] domains)
    {
        var set = new HashSet<string>(domains, StringComparer.OrdinalIgnoreCase);
        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var stale = await db.FederatedOutbox
            .Where(o => set.Contains(o.TargetServerDomain) || (o.FinalDestinationDomain != null && set.Contains(o.FinalDestinationDomain)))
            .ToListAsync();
        if (stale.Count > 0)
        {
            db.FederatedOutbox.RemoveRange(stale);
            await db.SaveChangesAsync();
        }
    }

    private async Task<(Guid UserId, Guid DeviceId)> SeedDeliverableRecipientAsync(WebApplicationFactory<Program> factory)
    {
        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var userId = Guid.NewGuid();
        var deviceId = Guid.NewGuid();
        db.Users.Add(new User
        {
            Id = userId,
            Username = "meshuser_" + Guid.NewGuid().ToString("N")[..8],
            CreatedAt = DateTimeOffset.UtcNow,
        });
        db.Devices.Add(new Device
        {
            Id = deviceId,
            UserId = userId,
            Name = "TestPhone",
            IdentityKeyPublic = RandomNumberGenerator.GetBytes(33),
            RegistrationId = 1,
            AllowUnidentifiedFromAnyone = true,
            SealedSenderSupported = true,
            CreatedAt = DateTimeOffset.UtcNow,
            LastSeenAt = DateTimeOffset.UtcNow,
        });
        await db.SaveChangesAsync();
        return (userId, deviceId);
    }

    [Fact]
    public async Task WellKnown_PublishesRelayEncryptionPublicKey_AndDisabledRelayRejects403()
    {
        using var a = new PeerIdentity("a-dis.mesh.test");
        using var b = new PeerIdentity("b-dis.mesh.test");

        using var factory = CreateServer(b, relayEnabled: false, (a, false));
        var client = factory.CreateClient();

        var wk = await client.GetFromJsonAsync<FederationServerInfoDto>("/.well-known/gdot-federation", JsonOpts);
        Assert.NotNull(wk);
        Assert.Equal(b.PubEnc, wk!.RelayEncryptionPublicKey);

        var outer = RelayEnvelopeCrypto.Seal(a.Signer, a.Domain, b.Domain, b.PubEnc, "/v1/s2s/messages", "{}", 3, TimeSpan.FromMinutes(10));
        var relayResp = await client.SendAsync(SignedPost(a, b.Domain, "/v1/s2s/relay", outer));
        Assert.Equal(HttpStatusCode.Forbidden, relayResp.StatusCode);

        var ann = RelayEnvelopeCrypto.SignRouteAnnouncement(a.Signer, a.Domain, [new("c.example", 1, [a.Domain, "c.example"])], TimeSpan.FromMinutes(5));
        var routeResp = await client.SendAsync(SignedPost(a, b.Domain, "/v1/s2s/routes", ann));
        Assert.Equal(HttpStatusCode.Forbidden, routeResp.StatusCode);
    }

    [Fact]
    public async Task NonTransitPeer_Rejected403_OnRelayAndRoutes()
    {
        using var restricted = new PeerIdentity("restricted.mesh.test");
        using var b = new PeerIdentity("b-nt.mesh.test");

        using var factory = CreateServer(b, relayEnabled: true, (restricted, false));
        var client = factory.CreateClient();

        var outer = RelayEnvelopeCrypto.Seal(restricted.Signer, restricted.Domain, b.Domain, b.PubEnc, "/v1/s2s/messages", "{}", 3, TimeSpan.FromMinutes(10));
        var relayResp = await client.SendAsync(SignedPost(restricted, b.Domain, "/v1/s2s/relay", outer));
        Assert.Equal(HttpStatusCode.Forbidden, relayResp.StatusCode);

        var ann = RelayEnvelopeCrypto.SignRouteAnnouncement(restricted.Signer, restricted.Domain, [new("c.example", 1, [restricted.Domain, "c.example"])], TimeSpan.FromMinutes(5));
        var routeResp = await client.SendAsync(SignedPost(restricted, b.Domain, "/v1/s2s/routes", ann));
        Assert.Equal(HttpStatusCode.Forbidden, routeResp.StatusCode);
    }

    [Fact]
    public async Task RelayEndpoint_EnforcesReplayProtection_LoopProtection_AndDeliversSealedMessageWithReceipt()
    {
        using var a = new PeerIdentity("a-deliv.mesh.test");
        using var b = new PeerIdentity("b-deliv.mesh.test");
        using var c = new PeerIdentity("c-deliv.mesh.test");

        using var factoryC = CreateServer(c, relayEnabled: true, (a, true), (b, true));
        var clientC = factoryC.CreateClient();
        var (recipientUserId, recipientDeviceId) = await SeedDeliverableRecipientAsync(factoryC);

        var idemKey = "relay-msg-" + Guid.NewGuid().ToString("N");
        var msgReq = new S2SDeliverMessageRequest(
            IdempotencyKey: idemKey,
            OriginServerDomain: a.Domain,
            RecipientUserId: recipientUserId,
            RecipientDeviceId: recipientDeviceId,
            MessageType: 0,
            CiphertextBase64: Convert.ToBase64String(Encoding.UTF8.GetBytes("OPAQUE_SEALED_E2EE_BLOB")),
            Sealed: true);

        var outer = RelayEnvelopeCrypto.Seal(
            a.Signer,
            a.Domain,
            c.Domain,
            c.PubEnc,
            "/v1/s2s/messages",
            JsonSerializer.Serialize(msgReq, JsonOpts),
            maxHops: 3,
            ttl: TimeSpan.FromMinutes(20));

        // 1. Deliver via relay peer b (c cannot tell from outer envelope that origin was a!)
        var deliveredOuter = outer with { HopCount = 1, VisitedDomains = [b.Domain] };
        var resp = await clientC.SendAsync(SignedPost(b, c.Domain, "/v1/s2s/relay", deliveredOuter));
        Assert.Equal(HttpStatusCode.OK, resp.StatusCode);

        var relayResp = await resp.Content.ReadFromJsonAsync<S2SRelayResponse>(JsonOpts);
        Assert.NotNull(relayResp);
        Assert.Equal("delivered", relayResp!.Status);
        Assert.NotNull(relayResp.Receipt);
        Assert.True(RelayEnvelopeCrypto.VerifyReceipt(relayResp.Receipt!, c.PubSign));

        // Verify message actually landed in C's database with metadata minimization for Sealed Sender.
        using (var scope = factoryC.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var env = await db.MessageEnvelopes.AsNoTracking()
                .FirstOrDefaultAsync(e => e.RecipientDeviceId == recipientDeviceId);
            Assert.NotNull(env);
            Assert.True(env!.Sealed);
            Assert.Null(env.OriginServerDomain);
            Assert.Equal("OPAQUE_SEALED_E2EE_BLOB", Encoding.UTF8.GetString(env.Ciphertext));
        }

        // 2. Replay same RelayId -> 409 Conflict!
        var replayResp = await clientC.SendAsync(SignedPost(b, c.Domain, "/v1/s2s/relay", deliveredOuter));
        Assert.Equal(HttpStatusCode.Conflict, replayResp.StatusCode);

        // 3. Loop protection: VisitedDomains already contains C -> 409 Conflict!
        var loopOuter = RelayEnvelopeCrypto.Seal(a.Signer, a.Domain, c.Domain, c.PubEnc, "/v1/s2s/messages", "{}", 3, TimeSpan.FromMinutes(10))
            with { HopCount = 1, VisitedDomains = [c.Domain] };
        var loopResp = await clientC.SendAsync(SignedPost(b, c.Domain, "/v1/s2s/relay", loopOuter));
        Assert.Equal(HttpStatusCode.Conflict, loopResp.StatusCode);
        await CleanupMeshRowsAsync(factoryC, a.Domain, b.Domain, c.Domain);
    }

    [Fact]
    public async Task ThreeHop_A_To_B_To_D_To_C_AndMidFlightReroute_WhenD_Dies()
    {
        using var a = new PeerIdentity("a-3hop.mesh.test");
        using var b = new PeerIdentity("b-3hop.mesh.test");
        using var d = new PeerIdentity("d-3hop.mesh.test");
        using var f = new PeerIdentity("f-3hop.mesh.test");
        using var c = new PeerIdentity("c-3hop.mesh.test");

        using var factoryB = CreateServer(b, relayEnabled: true, (a, true), (d, true), (f, true));
        using var factoryC = CreateServer(c, relayEnabled: true, (a, true), (f, true), (d, true));

        var clientB = factoryB.CreateClient();
        var clientC = factoryC.CreateClient();
        var (recipientUserId, recipientDeviceId) = await SeedDeliverableRecipientAsync(factoryC);

        // Teach B two routes to C: primary via D (2 hops), backup via F (2 hops).
        var annD = RelayEnvelopeCrypto.SignRouteAnnouncement(d.Signer, d.Domain, [new(c.Domain, 1, [d.Domain, c.Domain])], TimeSpan.FromMinutes(10));
        var annF = RelayEnvelopeCrypto.SignRouteAnnouncement(f.Signer, f.Domain, [new(c.Domain, 1, [f.Domain, c.Domain])], TimeSpan.FromMinutes(10));
        Assert.Equal(HttpStatusCode.OK, (await clientB.SendAsync(SignedPost(d, b.Domain, "/v1/s2s/routes", annD))).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await clientB.SendAsync(SignedPost(f, b.Domain, "/v1/s2s/routes", annF))).StatusCode);

        // A seals message for C (never exposing A or recipient ID in outer envelope!).
        var msgReq = new S2SDeliverMessageRequest(
            IdempotencyKey: "3hop-" + Guid.NewGuid().ToString("N"),
            OriginServerDomain: a.Domain,
            RecipientUserId: recipientUserId,
            RecipientDeviceId: recipientDeviceId,
            MessageType: 0,
            CiphertextBase64: Convert.ToBase64String(Encoding.UTF8.GetBytes("MULTI_HOP_SECRET")),
            Sealed: true);

        var outer = RelayEnvelopeCrypto.Seal(a.Signer, a.Domain, c.Domain, c.PubEnc, "/v1/s2s/messages", JsonSerializer.Serialize(msgReq, JsonOpts), maxHops: 4, ttl: TimeSpan.FromMinutes(20));

        // B accepts packet and queues it for D (202 Accepted).
        var bResp = await clientB.SendAsync(SignedPost(a, b.Domain, "/v1/s2s/relay", outer));
        Assert.Equal(HttpStatusCode.Accepted, bResp.StatusCode);
        var queued = await bResp.Content.ReadFromJsonAsync<S2SRelayResponse>(JsonOpts);
        Assert.Equal("queued", queued!.Status);
        Assert.Equal(d.Domain, queued.NextHopDomain);

        // Confirm B's queued outbox JSON leaks zero origin/recipient/payload metadata.
        using (var scope = factoryB.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var transitRow = await db.FederatedOutbox.AsNoTracking().SingleAsync(o => o.RelayId == outer.RelayId);
            Assert.True(transitRow.IsRelayEnvelope);
            Assert.DoesNotContain(a.Domain, transitRow.PayloadJson, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain(recipientUserId.ToString(), transitRow.PayloadJson, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("MULTI_HOP_SECRET", transitRow.PayloadJson, StringComparison.OrdinalIgnoreCase);
        }

        // Now run B's FederatedOutboxWorker where D is DEAD (503) -> B must mid-flight reroute via F -> C!
        var stubHttp = new StubHttpClient();
        stubHttp.Handler = async (peer, method, path, body, _) =>
        {
            if (peer == d.Domain)
                return new S2SHttpResult(false, 503, string.Empty, "D is filtered/offline");
            if (peer == f.Domain && path == "/v1/s2s/relay")
            {
                // F forwards straight to real server C!
                var forwarded = JsonSerializer.Deserialize<RelayOuterEnvelope>(body!, JsonOpts)!;
                var hopF = forwarded with { HopCount = forwarded.HopCount + 1, VisitedDomains = [.. forwarded.VisitedDomains, f.Domain] };
                // All WebApplicationFactory instances in this fixture share one Postgres DB;
                // remove B's RelaySeenEntry row so C behaves like an independent server database.
                using (var dbScope = factoryB.Services.CreateScope())
                {
                    var db = dbScope.ServiceProvider.GetRequiredService<AppDbContext>();
                    await db.RelaySeenEntries.Where(r => r.RelayId == forwarded.RelayId).ExecuteDeleteAsync();
                }
                var cHttpResp = await clientC.SendAsync(SignedPost(f, c.Domain, "/v1/s2s/relay", hopF));
                var cBody = await cHttpResp.Content.ReadAsStringAsync();
                return new S2SHttpResult(cHttpResp.IsSuccessStatusCode, (int)cHttpResp.StatusCode, cBody, cHttpResp.IsSuccessStatusCode ? null : cBody);
            }
            return new S2SHttpResult(false, 502, string.Empty, "unexpected peer");
        };

        var bOpts = factoryB.Services.GetRequiredService<IOptionsMonitor<FederationOptions>>();
        var bRouting = factoryB.Services.GetRequiredService<IMeshRoutingTable>();
        var bRegistry = factoryB.Services.GetRequiredService<IFederationPeerRegistry>();
        var bBreaker = factoryB.Services.GetRequiredService<IPeerCircuitBreaker>();

        using var workerFactory = factoryB.WithWebHostBuilder(wb =>
            wb.ConfigureServices(services =>
            {
                services.RemoveAll<IFederationHttpClient>();
                services.AddSingleton<IFederationHttpClient>(stubHttp);
                services.RemoveAll<IMeshRoutingTable>();
                services.AddSingleton(bRouting);
                services.RemoveAll<IFederationPeerRegistry>();
                services.AddSingleton(bRegistry);
                services.RemoveAll<IPeerCircuitBreaker>();
                services.AddSingleton(bBreaker);
            }));

        var worker = new FederatedOutboxWorker(
            workerFactory.Services.GetRequiredService<IServiceScopeFactory>(),
            bOpts,
            NullLogger<FederatedOutboxWorker>.Instance);

        var processed = await worker.ProcessPendingBatchAsync();
        Assert.True(processed >= 1);

        // Verify B tried D first, then dynamically rerouted via F!
        var callPeers = stubHttp.Calls.Select(x => x.Peer).ToList();
        Assert.Contains(d.Domain, callPeers);
        Assert.Contains(f.Domain, callPeers);

        // Verify message reached C's database intact!
        using (var scope = factoryC.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var env = await db.MessageEnvelopes.AsNoTracking()
                .FirstOrDefaultAsync(e => e.RecipientDeviceId == recipientDeviceId);
            Assert.NotNull(env);
            Assert.Equal("MULTI_HOP_SECRET", Encoding.UTF8.GetString(env!.Ciphertext));
        }
        await CleanupMeshRowsAsync(factoryC, a.Domain, b.Domain, d.Domain, f.Domain, c.Domain);
    }

    [Fact]
    public async Task BlackHoleRelay_Returns202AndDrops_TripsBreaker_AndFailsOverToHealthyRelay()
    {
        using var a = new PeerIdentity("a-bh.mesh.test");
        using var blackHoleB = new PeerIdentity("b-bh.mesh.test");
        using var healthyE = new PeerIdentity("e-bh.mesh.test");
        using var c = new PeerIdentity("c-bh.mesh.test");

        using var factoryA = CreateServer(a, relayEnabled: true, (blackHoleB, true), (healthyE, true), (c, false));
        using var factoryC = CreateServer(c, relayEnabled: true, (a, true), (healthyE, true));
        var clientC = factoryC.CreateClient();
        var (recipientUserId, recipientDeviceId) = await SeedDeliverableRecipientAsync(factoryC);

        var routingA = factoryA.Services.GetRequiredService<IMeshRoutingTable>();
        routingA.MergeAnnouncement(
            RelayEnvelopeCrypto.SignRouteAnnouncement(blackHoleB.Signer, blackHoleB.Domain, [new(c.Domain, 1, [blackHoleB.Domain, c.Domain])], TimeSpan.FromMinutes(10)),
            blackHoleB.Domain);
        routingA.MergeAnnouncement(
            RelayEnvelopeCrypto.SignRouteAnnouncement(healthyE.Signer, healthyE.Domain, [new(c.Domain, 1, [healthyE.Domain, c.Domain])], TimeSpan.FromMinutes(10)),
            healthyE.Domain);

        // B accepts 202 and silently drops packets; direct A->C fails with 503; E forwards cleanly to C!
        var stubHttp = new StubHttpClient();
        stubHttp.Handler = async (peer, method, path, body, _) =>
        {
            if (peer == c.Domain)
                return new S2SHttpResult(false, 503, string.Empty, "direct blocked");
            if (peer == blackHoleB.Domain && path == "/v1/s2s/relay")
            {
                var env = JsonSerializer.Deserialize<RelayOuterEnvelope>(body!, JsonOpts)!;
                return new S2SHttpResult(true, 202, JsonSerializer.Serialize(new S2SRelayResponse(env.RelayId, "queued", NextHopDomain: c.Domain), JsonOpts));
            }
            if (peer == healthyE.Domain && path == "/v1/s2s/relay")
            {
                var env = JsonSerializer.Deserialize<RelayOuterEnvelope>(body!, JsonOpts)!;
                var hop = env with { HopCount = 1, VisitedDomains = [healthyE.Domain] };
                var cResp = await clientC.SendAsync(SignedPost(healthyE, c.Domain, "/v1/s2s/relay", hop));
                return new S2SHttpResult(cResp.IsSuccessStatusCode, (int)cResp.StatusCode, await cResp.Content.ReadAsStringAsync());
            }
            return new S2SHttpResult(false, 502, string.Empty, "unexpected");
        };

        using var workerFactory = factoryA.WithWebHostBuilder(wb =>
            wb.ConfigureServices(services =>
            {
                services.RemoveAll<IFederationHttpClient>();
                services.AddSingleton<IFederationHttpClient>(stubHttp);
                services.RemoveAll<IMeshRoutingTable>();
                services.AddSingleton(routingA);
            }));

        var worker = new FederatedOutboxWorker(
            workerFactory.Services.GetRequiredService<IServiceScopeFactory>(),
            workerFactory.Services.GetRequiredService<IOptionsMonitor<FederationOptions>>(),
            NullLogger<FederatedOutboxWorker>.Instance);

        async Task EnqueueMsgAsync(string key)
        {
            using var scope = workerFactory.Services.CreateScope();
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var now = DateTimeOffset.UtcNow;
            db.FederatedOutbox.Add(new FederatedOutboxItem
            {
                Id = Guid.NewGuid(),
                IdempotencyKey = key,
                TargetServerDomain = c.Domain,
                EndpointPath = "/v1/s2s/messages",
                PayloadJson = JsonSerializer.Serialize(new S2SDeliverMessageRequest(
                    key, a.Domain, recipientUserId, recipientDeviceId, 0,
                    Convert.ToBase64String(Encoding.UTF8.GetBytes("MSG_" + key)), Sealed: true), JsonOpts),
                NextAttemptAt = now.AddSeconds(-1),
                Status = FederatedOutboxWorker.StatusPending,
                CreatedAt = now,
                ExpiresAt = now.AddHours(1),
            });
            await db.SaveChangesAsync();
        }

        // First 3 messages go through black-hole B (returns 202 and drops).
        for (var i = 0; i < 3; i++)
        {
            await EnqueueMsgAsync("bh-" + i + "-" + Guid.NewGuid().ToString("N")[..6]);
            await worker.ProcessPendingBatchAsync();
        }

        // Wait past BlackHoleGraceSeconds (1s) so SweepExpiredReceipts trips B's black-hole breaker!
        await Task.Delay(1200);

        // 4th message must automatically bypass B and deliver via healthy relay E -> C!
        var finalKey = "bh-ok-" + Guid.NewGuid().ToString("N")[..6];
        await EnqueueMsgAsync(finalKey);
        await worker.ProcessPendingBatchAsync();

        Assert.True(routingA.IsRouteCircuitOpen(c.Domain, blackHoleB.Domain));

        using (var scope = factoryC.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var delivered = await db.MessageEnvelopes.AsNoTracking()
                .FirstOrDefaultAsync(e => e.RecipientDeviceId == recipientDeviceId);
            Assert.NotNull(delivered);
            Assert.Equal("MSG_" + finalKey, Encoding.UTF8.GetString(delivered!.Ciphertext));
        }

        // Verify signed /v1/s2s/relay/receipt rejects forged receipt (403) and accepts valid receipt (200).
        var clientA = factoryA.CreateClient();
        var forgedReceipt = RelayEnvelopeCrypto.SignReceipt(blackHoleB.Signer, Guid.NewGuid(), c.Domain);
        Assert.Equal(HttpStatusCode.Forbidden, (await clientA.SendAsync(SignedPost(blackHoleB, a.Domain, "/v1/s2s/relay/receipt", forgedReceipt))).StatusCode);

        var validReceipt = RelayEnvelopeCrypto.SignReceipt(c.Signer, Guid.NewGuid(), c.Domain);
        Assert.Equal(HttpStatusCode.OK, (await clientA.SendAsync(SignedPost(blackHoleB, a.Domain, "/v1/s2s/relay/receipt", validReceipt))).StatusCode);
        await CleanupMeshRowsAsync(factoryA, a.Domain, blackHoleB.Domain, healthyE.Domain, c.Domain);
    }

    [Fact]
    public async Task PurgeCompletedAsync_RemovesExpiredRelaySeenEntries_Only()
    {
        using var a = new PeerIdentity("a-purge.mesh.test");
        using var factory = CreateServer(a, relayEnabled: true);

        var expiredId = Guid.NewGuid();
        var freshId = Guid.NewGuid();
        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var now = DateTimeOffset.UtcNow;
            db.RelaySeenEntries.Add(new RelaySeenEntry { RelayId = expiredId, SeenAtUtc = now.AddHours(-2), ExpiresAtUtc = now.AddMinutes(-5) });
            db.RelaySeenEntries.Add(new RelaySeenEntry { RelayId = freshId, SeenAtUtc = now, ExpiresAtUtc = now.AddHours(1) });
            await db.SaveChangesAsync();
        }

        var worker = new FederatedOutboxWorker(
            factory.Services.GetRequiredService<IServiceScopeFactory>(),
            factory.Services.GetRequiredService<IOptionsMonitor<FederationOptions>>(),
            NullLogger<FederatedOutboxWorker>.Instance);

        await worker.PurgeCompletedAsync();

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            Assert.False(await db.RelaySeenEntries.AnyAsync(r => r.RelayId == expiredId));
            Assert.True(await db.RelaySeenEntries.AnyAsync(r => r.RelayId == freshId));
        }
    }
}
