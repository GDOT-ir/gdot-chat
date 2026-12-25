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
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace GdotChat.Tests.Federation;

/// <summary>
/// SEC-36 integration tests:
///  - Account deletion removes FederatedGroupRoute rows in the same PostgreSQL transaction.
///  - When federation is enabled, durable FederatedOutboxItem route-retire notifications are
///    enqueued atomically for every distinct participating peer (excluding self).
///  - Peer /v1/s2s/groups/{groupId}/routes/retire removes matching routes idempotently when
///    signed by the user's home server and rejects spoofed requests from any other server with 403.
/// </summary>
[Collection("Integration")]
public sealed class FederatedRouteRetireSec36Tests
{
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
    };

    private readonly GdotChatWebApplicationFactory _baseFactory;

    public FederatedRouteRetireSec36Tests(GdotChatWebApplicationFactory baseFactory)
    {
        _baseFactory = baseFactory;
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

    private WebApplicationFactory<Program> CreateServer(PeerIdentity self, params PeerIdentity[] peers)
    {
        return _baseFactory.WithWebHostBuilder(builder =>
        {
            builder.UseSetting("Federation:Enabled", "true");
            builder.UseSetting("Federation:ServerDomain", self.Domain);
            builder.UseSetting("Federation:SigningPrivateKeyBase64", self.SeedBase64);
            builder.UseSetting("Federation:AllowPrivateAddresses", "true");
            builder.UseSetting("Federation:OutboxPollIntervalMs", "60000");
            for (var i = 0; i < peers.Length; i++)
            {
                builder.UseSetting($"Federation:Peers:{i}:Domain", peers[i].Domain);
                builder.UseSetting($"Federation:Peers:{i}:BaseUrl", $"http://127.0.0.1:{7200 + i}");
                builder.UseSetting($"Federation:Peers:{i}:PublicKeyBase64", peers[i].PubSign);
                builder.UseSetting($"Federation:Peers:{i}:Enabled", "true");
            }
        });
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

    private static async Task<HttpResponseMessage> DeleteAccountAsync(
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
        return await authed.SendAsync(httpReq);
    }

    [Fact]
    public async Task DeleteMe_WhenFederated_RemovesRoutes_AndEnqueuesDurableOutboxForDistinctPeers()
    {
        using var home = new PeerIdentity("home.sec36.test");
        using var peerA = new PeerIdentity("peera.sec36.test");
        using var peerB = new PeerIdentity("peerb.sec36.test");
        using var factory = CreateServer(home, peerA, peerB);

        var username = $"sec36_{Guid.NewGuid():N}"[..22].ToLowerInvariant();
        using var setup = factory.CreateClient();
        var auth = await setup.RegisterAsync(TestData.CreateRegisterRequest(username));

        var groupId = Guid.NewGuid();
        var otherUserId = Guid.NewGuid();
        var now = DateTimeOffset.UtcNow;

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            db.FederatedGroupRoutes.AddRange(
                new FederatedGroupRoute
                {
                    Id = Guid.NewGuid(),
                    GroupId = groupId,
                    HomeServerDomain = peerA.Domain,
                    RemoteUserId = auth.UserId,
                    RemoteServerDomain = home.Domain,
                    Role = "member",
                    JoinedAt = now,
                },
                new FederatedGroupRoute
                {
                    Id = Guid.NewGuid(),
                    GroupId = groupId,
                    HomeServerDomain = peerA.Domain,
                    RemoteUserId = otherUserId,
                    RemoteServerDomain = peerB.Domain,
                    Role = "member",
                    JoinedAt = now,
                },
                new FederatedGroupRoute
                {
                    Id = Guid.NewGuid(),
                    GroupId = groupId,
                    HomeServerDomain = peerA.Domain,
                    RemoteUserId = Guid.NewGuid(),
                    RemoteServerDomain = home.Domain,
                    Role = "member",
                    JoinedAt = now,
                });
            await db.SaveChangesAsync();
        }

        var resp = await DeleteAccountAsync(factory, auth, username);
        Assert.Equal(HttpStatusCode.OK, resp.StatusCode);

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            // Deleted user's route removed; other members' routes untouched.
            Assert.False(await db.FederatedGroupRoutes.AnyAsync(r => r.GroupId == groupId && r.RemoteUserId == auth.UserId));
            Assert.Equal(2, await db.FederatedGroupRoutes.CountAsync(r => r.GroupId == groupId));

            // Durable outbox entries queued for peerA (group home) and peerB (co-member), never self.
            var expectedPath = $"/v1/s2s/groups/{groupId:D}/routes/retire";
            var outbox = await db.FederatedOutbox
                .Where(o => o.EndpointPath == expectedPath)
                .OrderBy(o => o.TargetServerDomain)
                .ToListAsync();

            Assert.Equal(2, outbox.Count);
            Assert.Equal([peerA.Domain, peerB.Domain], outbox.Select(o => o.TargetServerDomain).ToArray());
            Assert.All(outbox, o =>
            {
                Assert.Equal("pending", o.Status);
                Assert.True(o.IdempotencyKey.Length <= 128);
                var payload = JsonSerializer.Deserialize<S2SGroupRouteRetireRequest>(o.PayloadJson, JsonOpts);
                Assert.NotNull(payload);
                Assert.Equal(groupId, payload!.GroupId);
                Assert.Equal(auth.UserId, payload.UserId);
                Assert.Equal(home.Domain, payload.UserHomeServerDomain);
            });

            // Clean up isolated outbox/route rows created by this test.
            db.FederatedOutbox.RemoveRange(outbox);
            var leftovers = await db.FederatedGroupRoutes.Where(r => r.GroupId == groupId).ToListAsync();
            db.FederatedGroupRoutes.RemoveRange(leftovers);
            await db.SaveChangesAsync();
        }
    }

    [Fact]
    public async Task PeerRetireEndpoint_RemovesRouteForHomeServer_IsIdempotent_AndRejectsSpoofing()
    {
        using var peer = new PeerIdentity("peer.sec36.test");
        using var userHome = new PeerIdentity("alicehome.sec36.test");
        using var evil = new PeerIdentity("evil.sec36.test");
        using var factory = CreateServer(peer, userHome, evil);
        var client = factory.CreateClient();

        var groupId = Guid.NewGuid();
        var aliceId = Guid.NewGuid();
        var bobId = Guid.NewGuid();
        var now = DateTimeOffset.UtcNow;

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            db.FederatedGroupRoutes.AddRange(
                new FederatedGroupRoute
                {
                    Id = Guid.NewGuid(),
                    GroupId = groupId,
                    HomeServerDomain = peer.Domain,
                    RemoteUserId = aliceId,
                    RemoteServerDomain = userHome.Domain,
                    Role = "member",
                    JoinedAt = now,
                },
                new FederatedGroupRoute
                {
                    Id = Guid.NewGuid(),
                    GroupId = groupId,
                    HomeServerDomain = peer.Domain,
                    RemoteUserId = bobId,
                    RemoteServerDomain = evil.Domain,
                    Role = "member",
                    JoinedAt = now,
                });
            await db.SaveChangesAsync();
        }

        var path = $"/v1/s2s/groups/{groupId:D}/routes/retire";
        var retireReq = new S2SGroupRouteRetireRequest(groupId, aliceId, userHome.Domain, now);

        // 1. Spoofed request signed by evil.sec36.test claiming userHome.Domain -> 403, route preserved.
        var spoofResp = await client.SendAsync(SignedPost(evil, peer.Domain, path, retireReq));
        Assert.Equal(HttpStatusCode.Forbidden, spoofResp.StatusCode);
        var spoofJson = await spoofResp.Content.ReadAsStringAsync();
        Assert.Contains("ONLY_USER_HOME_SERVER_MAY_RETIRE_ROUTE", spoofJson);

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            Assert.True(await db.FederatedGroupRoutes.AnyAsync(r => r.GroupId == groupId && r.RemoteUserId == aliceId));
        }

        // 2. Legitimate request signed by userHome.Domain -> 200, removes alice only.
        var okResp = await client.SendAsync(SignedPost(userHome, peer.Domain, path, retireReq));
        Assert.Equal(HttpStatusCode.OK, okResp.StatusCode);
        var okBody = await okResp.Content.ReadFromJsonAsync<S2SGroupRouteRetireResponse>(JsonOpts);
        Assert.NotNull(okBody);
        Assert.Equal(1, okBody!.RetiredRoutes);

        // 3. Replayed legitimate request -> 200, idempotent (0 removed).
        var replayResp = await client.SendAsync(SignedPost(userHome, peer.Domain, path, retireReq));
        Assert.Equal(HttpStatusCode.OK, replayResp.StatusCode);
        var replayBody = await replayResp.Content.ReadFromJsonAsync<S2SGroupRouteRetireResponse>(JsonOpts);
        Assert.Equal(0, replayBody!.RetiredRoutes);

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            Assert.False(await db.FederatedGroupRoutes.AnyAsync(r => r.GroupId == groupId && r.RemoteUserId == aliceId));
            Assert.True(await db.FederatedGroupRoutes.AnyAsync(r => r.GroupId == groupId && r.RemoteUserId == bobId));
            var leftovers = await db.FederatedGroupRoutes.Where(r => r.GroupId == groupId).ToListAsync();
            db.FederatedGroupRoutes.RemoveRange(leftovers);
            await db.SaveChangesAsync();
        }
    }
}
